import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SalesReturn, SalesReturnItem } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { activeLinkWhere, hasLinkAccess, linkAccessSelect } from '../customers/link-access';
import { PrismaService } from '../prisma/prisma.service';
import { moveStock } from '../products/stock-ledger';
import { CreateSalesReturnDto, PreviewSalesReturnDto, refundMethods } from './dto/sales-return.dto';
import { allocateReturn, digest, proofItems, returnState } from './return-allocation';

type Totals = Pick<SalesReturn, 'total' | 'creditAmount' | 'refundAmount' | 'remainingAfter'>;
type Document = SalesReturn & { items: SalesReturnItem[] };
function amounts(row: Totals) {
  return { total: Number(row.total), creditAmount: Number(row.creditAmount),
    refundAmount: Number(row.refundAmount), remainingAfter: Number(row.remainingAfter) };
}
function itemView(row: Prisma.SalesReturnItemUncheckedCreateWithoutSalesReturnInput) {
  return { description: row.description, qty: Number(row.qty), amount: Number(row.amount), restock: row.restock };
}
function proof(row: Document) {
  return { ...amounts(row), returnNumber: row.returnNumber, refundMethod: row.refundMethod,
    createdAt: row.createdAt, items: row.items.map(itemView) };
}
function history(row: Document) {
  return { ...proof(row), reason: row.reason, publicId: hasLinkAccess(row) ? row.publicId : null };
}

@Injectable()
export class SalesReturnsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async list(businessId: string, invoiceId: string, actorId: string) {
    const { invoice, version, lines, balance } = await returnState(this.prisma, businessId, invoiceId, actorId);
    return { version, currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      invoiceNumber: invoice.invoiceNumber, remaining: Number(balance.remaining),
      items: lines.map(line => ({ invoiceItemId: line.id, description: line.description, qty: line.qty.toNumber(),
        availableQty: line.availableQty.toNumber(), restockableQty: line.restockableQty.toNumber(), tracked: line.tracked })),
      history: invoice.salesReturns.map(history) };
  }

  async preview(businessId: string, invoiceId: string, actorId: string, dto: PreviewSalesReturnDto) {
    const plan = allocateReturn(await returnState(this.prisma, businessId, invoiceId, actorId), dto);
    return { ...amounts(plan), items: plan.parts.map(itemView) };
  }

  async create(businessId: string, invoiceId: string, actorId: string, dto: CreateSalesReturnDto) {
    const reason = dto.reason.trim();
    if (!reason || reason.length > 300) throw new BadRequestException('Isi alasan retur, maksimal 300 karakter.');
    const requestId = 'return:' + businessId + ':' + dto.requestId.toLowerCase();
    const payloadHash = digest([actorId, invoiceId, dto.expectedVersion, reason, dto.confirmedRefundAmount, dto.refundMethod,
      dto.items.map(line => [line.invoiceItemId, line.qty, line.restock])]);
    return this.prisma.$transaction(async tx => {
      const state = await returnState(tx, businessId, invoiceId, actorId);
      const prior = await tx.salesReturn.findUnique({ where: { requestId }, include: proofItems });
      if (prior) {
        if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi retur sudah digunakan.');
        return history(prior);
      }
      const plan = allocateReturn(state, dto);
      const { creditAmount, refundAmount, total, remainingAfter } = plan;
      if (Number(refundAmount) !== dto.confirmedRefundAmount ||
          (refundAmount > 0n ? !refundMethods.includes(dto.refundMethod ?? '') : dto.refundMethod !== undefined)) {
        throw new BadRequestException('Konfirmasikan nominal dan metode dana yang sudah dikembalikan.');
      }
      const createdAt = new Date();
      const prefix = 'RT-' + jakartaDateKey(createdAt).slice(0, 7).replace('-', '') + '-';
      const count = await tx.salesReturn.count({ where: { businessId, returnNumber: { startsWith: prefix } } });
      const returnNumber = prefix + String(count + 1).padStart(4, '0');
      const { customerId, currencyCode } = state.invoice;
      // Only the outstanding part creates a credit. The cash refund is a separate outflow.
      const credit = creditAmount > 0n ? await tx.creditNote.create({ data: {
        businessId, invoiceId, customerId, currencyCode, creditNoteNumber: 'CN-' + returnNumber,
        reason: 'Retur ' + returnNumber, status: 'applied', appliedAt: createdAt, issueDate: createdAt,
        total: creditAmount, subtotal: creditAmount, appliedAmount: creditAmount,
        items: { create: { description: 'Retur ' + returnNumber, qty: 1, unitPrice: creditAmount, amount: creditAmount } },
      } }) : null;
      const row = await tx.salesReturn.create({ data: {
        businessId, invoiceId, actorId, currencyCode, returnNumber, requestId, payloadHash, reason, createdAt,
        publicId: randomBytes(16).toString('hex'), creditNoteId: credit?.id, total, creditAmount, refundAmount,
        remainingAfter, refundMethod: dto.refundMethod,
      } });
      for (const { previouslyReversed, ...part } of plan.parts) {
        const saved = await tx.salesReturnItem.create({ data: { ...part, salesReturnId: row.id } });
        if (!saved.restock) continue;
        if (!saved.stockProductId || !saved.deliveryItemId) throw new ConflictException('Stok asal tidak tersedia.');
        await moveStock(tx, { businessId, productId: saved.stockProductId, actorId, kind: 'return', delta: saved.qty.toNumber(),
          sourceId: saved.id, reference: returnNumber, reason, reverseSource: saved.deliveryItemId, previouslyReversed });
      }
      if (credit) await tx.invoice.update({ where: { id: invoiceId }, data: { status: remainingAfter === 0n ? 'paid' : 'partial' } });
      await this.audit.log({ businessId, userId: actorId, action: 'create', resource: 'sales-return', resourceId: row.id,
        changes: { invoiceId, returnNumber, currencyCode, ...amounts(row), reason, refundMethod: row.refundMethod } }, tx);
      return history(await tx.salesReturn.findUniqueOrThrow({ where: { id: row.id }, include: proofItems }));
    });
  }

  async publicProof(publicId: string) {
    const now = new Date();
    const row = await this.prisma.salesReturn.findFirst({
      where: { publicId, ...activeLinkWhere(now) },
      include: { ...proofItems, invoice: { select: { ...linkAccessSelect, publicId: true, invoiceNumber: true,
        businessId: true, currencyCode: true, currencyMinorUnit: true, business: { select: { name: true } },
        customer: { select: { businessId: true, name: true } } } } },
    });
    if (!row || row.invoice.businessId !== row.businessId || row.invoice.customer.businessId !== row.businessId ||
        row.currencyCode !== row.invoice.currencyCode) throw new NotFoundException('Bukti retur tidak tersedia.');
    const { invoice } = row;
    return { ...proof(row), businessName: invoice.business.name, customerName: invoice.customer.name,
      invoiceNumber: invoice.invoiceNumber, invoicePublicId: hasLinkAccess(invoice, now) ? invoice.publicId : null,
      currencyCode: row.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit };
  }
}
