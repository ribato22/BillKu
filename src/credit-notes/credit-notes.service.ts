import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { CreditNote, CreditNoteItem, CreditNoteStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getInvoiceBalance, invoiceBalanceSelect, statusAfterSettlementChange } from '../invoices/invoice-balance';
import { captureIssuedCosts } from '../invoices/invoice-margin';
import { assertPeriodOpen } from '../common/period-lock';
import { auditedDocumentRequest, createAuditedDocumentOnce } from '../common/audited-document';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { CreateCreditNoteDto, UpdateCreditNoteDto } from './dto';

function ownedNote(businessId: string): Prisma.CreditNoteWhereInput {
  return {
    businessId, customer: { businessId },
    OR: [{ invoiceId: null }, { invoice: { businessId } }],
    items: { every: { OR: [{ productId: null }, { product: { businessId } }] } },
  };
}

function serialize<T extends CreditNote & { items: CreditNoteItem[] }>(note: T) {
  return {
    ...note, subtotal: Number(note.subtotal), taxAmount: Number(note.taxAmount),
    total: Number(note.total), appliedAmount: Number(note.appliedAmount),
    items: note.items.map(item => ({ ...item, unitPrice: Number(item.unitPrice), amount: Number(item.amount) })),
  };
}

@Injectable()
export class CreditNotesService {
  constructor(private prisma: PrismaService) {}

  async findAll(businessId: string, query: { status?: string; page?: number; limit?: number } = {}) {
    const { status, page = 1, limit = 20 } = query;
    if (status && !Object.values(CreditNoteStatus).includes(status as CreditNoteStatus)) {
      throw new BadRequestException('Unknown credit note status');
    }
    const where = { ...ownedNote(businessId), status: status as CreditNoteStatus | undefined };
    const [data, total] = await Promise.all([
      this.prisma.creditNote.findMany({
        where, include: { customer: { select: { id: true, name: true } }, invoice: { select: { id: true, invoiceNumber: true } }, items: true },
        orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      }),
      this.prisma.creditNote.count({ where }),
    ]);
    return { data: data.map(serialize), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(businessId: string, id: string) {
    const note = await this.prisma.creditNote.findFirst({
      where: { ...ownedNote(businessId), id },
      include: { customer: true, invoice: true, items: { include: { product: true } } },
    });
    if (!note) throw new NotFoundException('Credit Note not found');
    return serialize(note);
  }

  async findRequest(businessId: string, key: string, invoiceId?: string) {
    return this.prisma.$transaction(async tx => {
      const id = await auditedDocumentRequest(tx, businessId, 'credit-note', key, invoiceId);
      if (!id) return { status: 'missing', creditNoteId: null };
      const note = await tx.creditNote.findFirst({
        where: { ...ownedNote(businessId), id },
        select: { id: true, invoiceId: true, creditNoteNumber: true, status: true },
      });
      if (!note) return { status: 'deleted', creditNoteId: null };
      return { status: 'saved', creditNoteId: note.id, invoiceId: note.invoiceId,
        creditNoteNumber: note.creditNoteNumber, noteStatus: note.status };
    });
  }

  async create(businessId: string, dto: CreateCreditNoteDto, userId?: string) {
    const items = dto.items.map(({ productId, description, unitPrice, qty }) => {
      if (!Number.isSafeInteger(unitPrice) || unitPrice < 0 || !Number.isInteger(qty) || qty < 1 || qty > 2147483647) {
        throw new BadRequestException('Credit items require a positive quantity and an integer price in minor units');
      }
      return { productId, description, qty, unitPrice: BigInt(unitPrice), amount: BigInt(unitPrice) * BigInt(qty) };
    });
    const total = items.reduce((sum, item) => sum + item.amount, 0n);
    if (total <= 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) throw new BadRequestException('Invalid credit amount');

    const include = { customer: true, items: true } as const;
    const saved = await createAuditedDocumentOnce(this.prisma, {
      businessId, userId, resource: 'credit-note', invoiceId: dto.invoiceId, requestId: dto.requestId,
      payload: [dto.customerId, dto.currencyCode, dto.issueDate, dto.reason, dto.notes,
        dto.items.map(item => [item.productId, item.description, item.qty, item.unitPrice])],
    }, (tx, id) => tx.creditNote.findFirst({ where: { ...ownedNote(businessId), id }, include }), async tx => {
      const customer = await tx.customer.findFirst({
        where: { id: dto.customerId, businessId, deletedAt: null }, select: { business: { select: { defaultCurrencyCode: true } } },
      });
      if (!customer) throw new BadRequestException('Customer not found');
      const invoice = dto.invoiceId ? await tx.invoice.findFirst({
        where: { id: dto.invoiceId, businessId, customerId: dto.customerId }, select: { currencyCode: true },
      }) : null;
      if (dto.invoiceId && !invoice) throw new BadRequestException('Invoice must belong to this customer');
      const currencyCode = dto.currencyCode ?? invoice?.currencyCode ?? customer.business.defaultCurrencyCode;
      if ((invoice && currencyCode !== invoice.currencyCode) || !await tx.currency.count({ where: { code: currencyCode } })) {
        throw new BadRequestException('Invalid credit note currency');
      }
      const productIds = [...new Set(items.flatMap(item => item.productId ? [item.productId] : []))];
      if (productIds.length && await tx.product.count({ where: { businessId, id: { in: productIds } } }) !== productIds.length) {
        throw new BadRequestException('Product not found');
      }
      const issueDate = new Date(dto.issueDate);
      const prefix = 'CN-' + issueDate.toISOString().slice(0, 7).replace('-', '') + '-';
      const previous = await tx.creditNote.findMany({
        where: { businessId, creditNoteNumber: { startsWith: prefix } }, select: { creditNoteNumber: true },
      });
      const last = previous.reduce((max, note) => Math.max(max, Number(note.creditNoteNumber.slice(prefix.length)) || 0), 0);
      return tx.creditNote.create({
        data: {
          businessId, customerId: dto.customerId, invoiceId: dto.invoiceId, currencyCode, issueDate,
          creditNoteNumber: prefix + String(last + 1).padStart(4, '0'), reason: dto.reason, notes: dto.notes,
          subtotal: total, total, items: { create: items },
        },
        include,
      });
    });
    return serialize(saved);
  }

  async update(businessId: string, id: string, dto: UpdateCreditNoteDto) {
    return this.prisma.$transaction(async tx => {
      const note = await tx.creditNote.findFirst({ where: { ...ownedNote(businessId), id }, include: { salesReturn: { select: { id: true } } } });
      if (!note) throw new NotFoundException('Credit Note not found');
      if (note.salesReturn) throw new BadRequestException('Nota kredit otomatis dari retur tidak dapat diubah atau dibatalkan.');
      const changing = dto.status && dto.status !== note.status;
      if (changing && (dto.status === 'applied' || note.status === 'cancelled' ||
        (note.status === 'applied' && dto.status !== 'cancelled'))) {
        throw new BadRequestException('Invalid credit note transition. Use the invoice application action to apply a credit.');
      }
      const cancelledAt = changing && dto.status === 'cancelled' ? new Date() : undefined;
      // An applied credit keeps its original journal entry. Its reversal is
      // recorded separately on the cancellation date.
      if (cancelledAt && note.status === 'applied') await assertPeriodOpen(tx, businessId, cancelledAt);
      const updated = await tx.creditNote.update({
        where: { id }, data: {
          reason: dto.reason, notes: dto.notes, status: dto.status,
          cancelledAt,
        }, include: { customer: true, items: true },
      });
      if (changing && note.status === 'applied' && note.appliedAmount > 0n && note.invoiceId) {
        const invoice = await tx.invoice.findFirst({
          where: { id: note.invoiceId, businessId, customerId: note.customerId, currencyCode: note.currencyCode },
          select: { ...invoiceBalanceSelect, status: true, _count: { select: { paymentLinks: pendingCount } } },
        });
        if (invoice) {
          requireNoPendingPayment(invoice._count.paymentLinks);
          const before = getInvoiceBalance({ ...invoice, creditNotes: [...invoice.creditNotes, note] });
          if (invoice.status === 'paid' && before.remaining > 0n) {
            throw new BadRequestException('Rekonsiliasi tagihan lama ini sebelum membatalkan nota kredit.');
          }
          await captureIssuedCosts(tx, note.invoiceId, businessId, invoice.status);
          await tx.invoice.update({ where: { id: note.invoiceId }, data: { status: statusAfterSettlementChange(invoice) } });
        }
      }
      return serialize(updated);
    });
  }

  async remove(businessId: string, id: string) {
    const result = await this.prisma.creditNote.deleteMany({
      where: { ...ownedNote(businessId), id, status: { not: 'applied' }, appliedAt: null, appliedAmount: 0n },
    });
    if (!result.count) {
      if (!await this.prisma.creditNote.count({ where: { ...ownedNote(businessId), id } })) throw new NotFoundException('Credit Note not found');
      throw new BadRequestException('Cannot delete the history of an applied credit note');
    }
    return { message: 'Credit Note deleted' };
  }

  async applyToInvoice(businessId: string, id: string, invoiceId: string) {
    return this.prisma.$transaction(async tx => {
      const note = await tx.creditNote.findFirst({ where: { ...ownedNote(businessId), id } });
      if (!note) throw new NotFoundException('Credit Note not found');
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, businessId }, select: { ...invoiceBalanceSelect, status: true, invoiceNumber: true,
          _count: { select: { paymentLinks: pendingCount } } },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if ((note.invoiceId && note.invoiceId !== invoiceId) || note.customerId !== invoice.customerId || note.currencyCode !== invoice.currencyCode) {
        throw new BadRequestException('Credit note must match the invoice, customer and currency');
      }
      if (note.status === 'applied' && (!note.invoiceId || note.appliedAmount <= 0n)) {
        throw new BadRequestException('Nota kredit lama tidak memiliki bukti penerapan pada tagihan ini.');
      }
      if (note.status !== 'applied') {
        requireNoPendingPayment(invoice._count.paymentLinks);
        const { remaining } = getInvoiceBalance(invoice);
        if (note.status === 'cancelled' || invoice.status === 'paid' || note.total <= 0n || note.total > remaining) {
          throw new BadRequestException('Credit cannot be applied to the current outstanding balance');
        }
        const appliedAt = new Date();
        await assertPeriodOpen(tx, businessId, appliedAt);
        await tx.creditNote.update({
          where: { id }, data: { status: 'applied', invoiceId, appliedAmount: note.total, appliedAt },
        });
        await captureIssuedCosts(tx, invoiceId, businessId, invoice.status);
        await tx.invoice.update({ where: { id: invoiceId }, data: { status: note.total === remaining ? 'paid' : 'partial' } });
      }
      return {
        message: `Credit Note ${note.creditNoteNumber} applied to Invoice ${invoice.invoiceNumber}`,
        creditNoteId: id, invoiceId, appliedAmount: Number(note.status === 'applied' ? note.appliedAmount : note.total),
      };
    });
  }
}
