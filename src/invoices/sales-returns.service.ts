import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SalesReturn, SalesReturnItem } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { activeLinkWhere, hasLinkAccess, linkAccessSelect } from '../customers/link-access';
import { assertCashAccount } from '../payments/cash-account';
import { checkCashOutflow } from '../payments/cash-outflow';
import { PrismaService } from '../prisma/prisma.service';
import { moveStock } from '../products/stock-ledger';
import { CreateSalesReturnDto, PreviewSalesReturnDto, PreviewReturnRevisionDto, SaveReturnRevisionDto, refundMethods } from './dto/sales-return.dto';
import { allocateReturn, digest, proofItems, returnState } from './return-allocation';
import { refundPortions } from './refund-portions';
import { ReturnPlan, ReturnState, revisionPlan } from './return-revision';
import { statusAfterSettlementChange } from './invoice-balance';

type Totals = Pick<SalesReturn, 'total' | 'creditAmount' | 'refundAmount' | 'remainingAfter'>;
type Document = SalesReturn & { items: SalesReturnItem[] };
type RefundInput = CreateSalesReturnDto | SaveReturnRevisionDto;

function requestReference(businessId: string, key: string, revision = false) {
  return (revision ? 'return-revision:' : 'return:') + businessId + ':' + key.toLowerCase();
}

function validRefundDetails(delta: bigint, { refundMethod, cashAccountId }: RefundInput) {
  if (delta <= 0n) return refundMethod === undefined && cashAccountId === undefined;
  return refundMethods.includes(refundMethod ?? '');
}

function refundPayload({ refundMethod, items, cashAccountId }: RefundInput) {
  // Preserve the stored hash for requests sent before account selection was supported.
  return [refundMethod, items.map(line => [line.invoiceItemId, line.qty, line.restock]),
    ...(cashAccountId === undefined ? [] : [cashAccountId])];
}

function amounts(row: Totals) {
  return { total: Number(row.total), creditAmount: Number(row.creditAmount),
    refundAmount: Number(row.refundAmount), remainingAfter: Number(row.remainingAfter) };
}
function itemView(row: Prisma.SalesReturnItemUncheckedCreateWithoutSalesReturnInput) {
  return { description: row.description, qty: Number(row.qty), amount: Number(row.amount), restock: row.restock };
}
function proof(row: Document, replacementNumber: string | null = null) {
  return { ...amounts(row), returnNumber: row.returnNumber, refundMethod: row.refundMethod,
    status: row.reversedAt ? (row.replacementId ? 'corrected' : 'cancelled') : 'active',
    reversedAt: row.reversedAt, replacementNumber,
    createdAt: row.createdAt, items: row.items.map(itemView) };
}
function history(row: Document, state: ReturnState, replacementNumber?: string) {
  return { ...proof(row, replacementNumber ?? state.invoice.salesReturns.find(r => r.id === row.replacementId)?.returnNumber),
    id: row.id, reason: row.reason, reversalReason: row.reversalReason, publicId: hasLinkAccess(row) ? row.publicId : null,
    items: row.items.map(item => ({ ...itemView(item), invoiceItemId: item.invoiceItemId,
      restockableQty: state.lines.find(line => line.id === item.invoiceItemId)?.deliveries.some(
        d => d.id === item.deliveryItemId && d.eligible) ? Number(item.qty) : 0 })) };
}

@Injectable()
export class SalesReturnsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async findRequest(businessId: string, invoiceId: string, actorId: string, key: string, revisionId?: string) {
    if (revisionId !== undefined && (typeof revisionId !== 'string' || !revisionId.trim() || revisionId.length > 128)) {
      throw new BadRequestException('Referensi retur tidak valid.');
    }
    const reference = requestReference(businessId, key, revisionId !== undefined);
    const changed = { status: 'changed', invoiceId };
    const missing = { status: 'missing', invoiceId };
    const saved = (returnNumber: string) => ({ status: 'saved', invoiceId, returnNumber });
    return this.prisma.$transaction(async tx => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, businessId, business: { userId: actorId }, customer: { businessId } },
        select: { currencyCode: true },
      });
      if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
      const scope = { businessId, invoiceId, currencyCode: invoice.currencyCode };
      // A correction uses the same key on the archived original and the new return.
      // Resolve the original first, and never return a public proof URL on recovery.
      const row = await tx.salesReturn.findUnique({
        where: revisionId ? { businessId, reversalId: reference } : { businessId, requestId: reference },
        select: { id: true, invoiceId: true, currencyCode: true, actorId: true, returnNumber: true,
          reversedAt: true, reversedBy: true, replacementId: true },
      });
      if (!row) {
        if (!revisionId) return missing;
        const target = await tx.salesReturn.findUnique({ where: { ...scope, id: revisionId }, select: { reversedAt: true } });
        if (!target) throw new NotFoundException('Retur tidak ditemukan.');
        return target.reversedAt ? changed : missing;
      }
      if (row.invoiceId !== invoiceId || row.currencyCode !== invoice.currencyCode ||
          (revisionId ? row.id !== revisionId || row.reversedBy !== actorId : row.actorId !== actorId)) {
        throw new ConflictException('Referensi retur sudah digunakan untuk transaksi berbeda.');
      }
      if (!revisionId) return row.reversedAt ? changed : saved(row.returnNumber);
      if (!row.replacementId) return saved(row.returnNumber);
      const replacement = await tx.salesReturn.findUnique({
        where: { ...scope, id: row.replacementId, requestId: reference, actorId, reversedAt: null },
        select: { returnNumber: true },
      });
      return replacement ? saved(replacement.returnNumber) : changed;
    });
  }

  async list(businessId: string, invoiceId: string, actorId: string) {
    const state = await returnState(this.prisma, businessId, invoiceId, actorId);
    const { invoice, version, lines, balance } = state;
    return { version, currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      invoiceNumber: invoice.invoiceNumber, freeInvoice: invoice.total === 0n, remaining: Number(balance.remaining),
      items: lines.map(line => ({ invoiceItemId: line.id, description: line.description, qty: line.qty.toNumber(),
        availableQty: line.availableQty.toNumber(), restockableQty: line.restockableQty.toNumber(), tracked: line.tracked })),
      history: invoice.salesReturns.map(row => history(row, state)) };
  }

  async preview(businessId: string, invoiceId: string, actorId: string, dto: PreviewSalesReturnDto) {
    const plan = allocateReturn(await returnState(this.prisma, businessId, invoiceId, actorId), dto);
    return { ...amounts(plan), items: plan.parts.map(itemView) };
  }

  async create(businessId: string, invoiceId: string, actorId: string, dto: CreateSalesReturnDto) {
    const reason = dto.reason.trim();
    if (!reason || reason.length > 300) throw new BadRequestException('Isi alasan retur, maksimal 300 karakter.');
    const requestId = requestReference(businessId, dto.requestId);
    const payloadHash = digest([actorId, invoiceId, dto.expectedVersion, reason, dto.confirmedRefundAmount, ...refundPayload(dto)]);
    return this.prisma.$transaction(async tx => {
      const state = await returnState(tx, businessId, invoiceId, actorId);
      const prior = await tx.salesReturn.findUnique({ where: { requestId }, include: proofItems });
      if (prior) {
        if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi retur sudah digunakan.');
        return history(prior, state);
      }
      const plan = allocateReturn(state, dto);
      const { refundAmount } = plan;
      if (Number(refundAmount) !== dto.confirmedRefundAmount || !validRefundDetails(refundAmount, dto)) {
        throw new BadRequestException('Konfirmasikan nominal dan metode dana yang sudah dikembalikan.');
      }
      const createdAt = new Date();
      await assertPeriodOpen(tx, businessId, createdAt);
      return history(await this.post(tx, state, plan, { actorId, requestId, payloadHash, reason,
        refundMethod: dto.refundMethod, cashAccountId: dto.cashAccountId, createdAt }), state);
    });
  }

  private async post(tx: Prisma.TransactionClient, state: ReturnState, plan: ReturnPlan, meta: {
    actorId: string; requestId: string; payloadHash: string; reason: string; refundMethod?: string; cashAccountId?: string;
    createdAt: Date; revision?: { refundDelta: bigint };
  }) {
    const { creditAmount, refundAmount, total, remainingAfter } = plan;
    const { actorId, requestId, payloadHash, reason, refundMethod, cashAccountId, createdAt } = meta;
    const { businessId, id: invoiceId } = state.invoice;
    const prefix = 'RT-' + jakartaDateKey(createdAt).slice(0, 7).replace('-', '') + '-';
    const count = await tx.salesReturn.count({ where: { businessId, returnNumber: { startsWith: prefix } } });
    const returnNumber = prefix + String(count + 1).padStart(4, '0');
    const { customerId, currencyCode } = state.invoice;
    await assertCashAccount(tx, businessId, currencyCode, createdAt, cashAccountId);
    // A replacement includes earlier portions already paid from their own accounts.
    await checkCashOutflow(tx, businessId, cashAccountId, meta.revision?.refundDelta ?? refundAmount, state.invoice.currencyMinorUnit);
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
      remainingAfter, refundMethod, cashAccountId,
    } });
    for (const { previouslyReversed, ...part } of plan.parts) {
      const saved = await tx.salesReturnItem.create({ data: { ...part, salesReturnId: row.id } });
      if (!saved.restock || meta.revision) continue;
      if (!saved.stockProductId || !saved.deliveryItemId) throw new ConflictException('Stok asal tidak tersedia.');
      await moveStock(tx, { businessId, productId: saved.stockProductId, actorId, kind: 'return', delta: saved.qty.toNumber(),
        sourceId: saved.id, reference: returnNumber, reason, reverseSource: saved.deliveryItemId, previouslyReversed });
    }
    if (state.invoice.total > 0n && (credit || meta.revision)) await tx.invoice.update({ where: { id: invoiceId }, data: {
      status: credit ? (remainingAfter === 0n ? 'paid' : 'partial') : statusAfterSettlementChange(state.invoice) } });
    await this.audit.log({ businessId, userId: actorId, action: 'create', resource: 'sales-return', resourceId: row.id,
      changes: { invoiceId, returnNumber, currencyCode, ...amounts(row), reason, refundMethod: row.refundMethod, cashAccountId } }, tx);
    return tx.salesReturn.findUniqueOrThrow({ where: { id: row.id }, include: proofItems });
  }

  async previewRevision(businessId: string, invoiceId: string, returnId: string, actorId: string, dto: PreviewReturnRevisionDto) {
    return this.prisma.$transaction(async tx => {
      const current = await returnState(tx, businessId, invoiceId, actorId);
      const { prior, plan, stockChanges, refundDelta } = await revisionPlan(tx, current, returnId, actorId, dto);
      return { ...amounts(plan), items: plan.parts.map(itemView), previousRefundAmount: Number(prior.refundAmount),
        refundDelta: Number(refundDelta), stockChanges, stockDelta: stockChanges.reduce((n, row) => n + row.delta, 0) };
    });
  }

  async revise(businessId: string, invoiceId: string, returnId: string, actorId: string, dto: SaveReturnRevisionDto) {
    const reason = dto.reason?.trim();
    if (!reason || reason.length > 300) throw new BadRequestException('Isi alasan koreksi retur, maksimal 300 karakter.');
    const reversalId = requestReference(businessId, dto.requestId, true);
    const reversalHash = digest([actorId, invoiceId, returnId, dto.expectedVersion, reason, dto.confirmedRefundDelta,
      ...refundPayload(dto)]);
    return this.prisma.$transaction(async tx => {
      const current = await returnState(tx, businessId, invoiceId, actorId);
      const done = await tx.salesReturn.findUnique({ where: { reversalId }, include: proofItems });
      if (done) {
        if (done.reversalHash !== reversalHash) throw new ConflictException('Referensi koreksi sudah digunakan.');
        return history(done, current);
      }
      const { prior, state, plan, changes, refundDelta } = await revisionPlan(tx, current, returnId, actorId, dto);
      const portions = refundPortions(current.invoice.salesReturns).filter(p => p.activeId === returnId);
      if (portions.length && await tx.bankStatementEntry.findFirst({
        where: { businessId, recordKind: 'customerRefund', recordId: { in: portions.map(p => p.origin.id) } },
        select: { id: true },
      })) throw new ConflictException('Lepaskan pencocokan di Rekonsiliasi Bank sebelum mengubah retur ini.');
      if (dto.confirmedRefundDelta !== Number(refundDelta) || !validRefundDetails(refundDelta, dto)) {
        throw new BadRequestException('Konfirmasikan selisih dana yang benar-benar diselesaikan.');
      }
      const reversedAt = new Date();
      await assertPeriodOpen(tx, businessId, reversedAt);
      if (prior.creditNoteId) await tx.creditNote.update({
        where: { id: prior.creditNoteId, businessId, invoiceId, status: 'applied' },
        data: { status: 'cancelled', cancelledAt: reversedAt },
      });
      const replacement = plan.parts.length ? await this.post(tx, state, plan, {
        actorId, requestId: reversalId, payloadHash: reversalHash, reason, createdAt: reversedAt, revision: { refundDelta },
        // Only new money leaves this account. Earlier refund portions keep their original accounts.
        cashAccountId: dto.cashAccountId,
        refundMethod: plan.refundAmount ? dto.refundMethod ?? prior.refundMethod ?? 'other' : undefined,
      }) : null;
      if (!replacement && state.invoice.total > 0n) await tx.invoice.update({ where: { id: invoiceId }, data: { status: statusAfterSettlementChange(state.invoice) } });
      for (const change of changes.sort((a, b) => b.delta - a.delta)) {
        await moveStock(tx, { businessId, productId: change.productId, actorId, delta: change.delta, reason,
          kind: 'return_correction', sourceId: prior.id + ':' + change.deliveryId, reference: prior.returnNumber,
          reverseSource: change.deliveryId, previouslyReversed: change.previouslyReversed });
      }
      const archived = await tx.salesReturn.update({
        where: { id: returnId, reversedAt: null }, include: proofItems,
        data: { reversalId, reversalHash, reversalReason: reason, reversedAt, reversedBy: actorId, replacementId: replacement?.id },
      });
      await this.audit.log({ businessId, userId: actorId, action: replacement ? 'correct' : 'cancel', resource: 'sales-return',
        resourceId: returnId, changes: { invoiceId, reason, returnNumber: prior.returnNumber, replacementNumber: replacement?.returnNumber,
          before: amounts(prior), after: amounts(plan), refundDelta: Number(refundDelta), currencyCode: prior.currencyCode } }, tx);
      return history(archived, current, replacement?.returnNumber);
    });
  }

  async publicProof(publicId: string) {
    const now = new Date();
    const row = await this.prisma.salesReturn.findFirst({
      where: { publicId, ...activeLinkWhere(now) },
      include: { ...proofItems, invoice: { select: { ...linkAccessSelect, publicId: true, invoiceNumber: true, total: true,
        businessId: true, currencyCode: true, currencyMinorUnit: true, business: { select: { name: true } },
        customer: { select: { businessId: true, name: true } } } } },
    });
    if (!row || row.invoice.businessId !== row.businessId || row.invoice.customer.businessId !== row.businessId ||
        row.currencyCode !== row.invoice.currencyCode) throw new NotFoundException('Bukti retur tidak tersedia.');
    const { invoice } = row;
    const replacement = row.replacementId && await this.prisma.salesReturn.findFirst({
      where: { id: row.replacementId, invoiceId: row.invoiceId, businessId: row.businessId }, select: { returnNumber: true },
    });
    return { ...proof(row, replacement ? replacement.returnNumber : null), businessName: invoice.business.name, customerName: invoice.customer.name,
      invoiceNumber: invoice.invoiceNumber, freeInvoice: invoice.total === 0n, invoicePublicId: hasLinkAccess(invoice, now) ? invoice.publicId : null,
      currencyCode: row.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit };
  }
}
