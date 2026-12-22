import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CancelPaymentDto, CreatePaymentDto } from './dto';
import { getInvoiceBalance, invoiceBalanceSelect, statusAfterSettlementChange } from '../invoices/invoice-balance';
import { documentAmount, paymentView, paymentViewSelect, receiptAccessSelect, receiptNumber, receiptPartiesSelect, receiptSnapshot } from './payment-receipt';
import { hasLinkAccess, linkAccessSelect } from '../customers/link-access';
import type { CurrentUserData } from '../auth/decorators';
import { captureIssuedCosts } from '../invoices/invoice-margin';
import { assertPeriodOpen } from '../common/period-lock';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { assertCashAccount } from './cash-account';
import { guardCashRevision } from './cash-outflow';
import {
  canCorrect, correctionChecks, correctionCandidates, correctionResult, previewCorrection,
  correctPayment, ConfirmPaymentCorrection, ReviewPaymentCorrection,
} from './payment-correction';

const historyInvoiceSelect = {
  id: true, invoiceNumber: true, status: true, total: true, currencyCode: true, currencyMinorUnit: true,
  customer: { select: { name: true } },
} as const;

@Injectable()
export class PaymentsService {
  constructor(private prisma: PrismaService) {}

  correctionCandidates(user: CurrentUserData, invoiceId: string, id: string, q: string, page: number, pageSize: number) {
    return this.prisma.$transaction(tx => correctionCandidates(tx, user, invoiceId, id, q, page, pageSize));
  }

  correctionResult(user: CurrentUserData, invoiceId: string, id: string, requestId: string) {
    return this.prisma.$transaction(tx => correctionResult(tx, user, invoiceId, id, requestId));
  }

  previewCorrection(user: CurrentUserData, invoiceId: string, id: string, input: ReviewPaymentCorrection) {
    return this.prisma.$transaction(tx => previewCorrection(tx, user, invoiceId, id, input));
  }

  correctPayment(user: CurrentUserData, invoiceId: string, id: string, input: ConfirmPaymentCorrection) {
    return this.prisma.$transaction(tx => correctPayment(tx, this, user, invoiceId, id, input));
  }

  async findPublicReceipt(publicId: string | null) {
    const missing = () => new NotFoundException('Kuitansi tidak tersedia.');
    if (!publicId || !/^[a-f0-9]{32}$/.test(publicId)) throw missing();
    const where = { receiptPublicId: publicId };
    const select = {
      ...linkAccessSelect, originalReceiptNumber: true,
      amount: true, currencyCode: true, receiptInvoiceNumber: true, receiptBusinessName: true, receiptCustomerName: true,
      invoice: { select: {
        ...invoiceBalanceSelect, ...receiptPartiesSelect, ...linkAccessSelect, publicId: true, invoiceNumber: true,
        _count: { select: { paymentLinks: pendingCount } },
        currencyMinorUnit: true, status: true,
      } },
    } as const;
    const active = await this.prisma.payment.findUnique({ where, select: {
      balanceUse: { select: { id: true } },
      receiptExcessAmount: true,
      ...select, date: true, method: true, receiptRemainingAfter: true, receiptInvoiceTotal: true,
    } });
    const payment = active ?? await this.prisma.cancelledPayment.findUnique({ where, select: { ...select, cancelledAt: true } });
    if (!payment || payment.amount <= 0n || !hasLinkAccess(payment)) throw missing();
    const invoice = payment.invoice;
    if (invoice.status === 'draft' || invoice.businessId !== invoice.customer.businessId ||
        invoice.currencyCode !== payment.currencyCode) throw missing();
    const document = {
      publicId, receiptNumber: receiptNumber(publicId, payment.originalReceiptNumber),
      invoicePublicId: hasLinkAccess(invoice) ? invoice.publicId : null,
      invoiceNumber: payment.receiptInvoiceNumber ?? invoice.invoiceNumber,
      businessName: payment.receiptBusinessName ?? invoice.business.name,
      customerName: payment.receiptCustomerName ?? invoice.customer.name,
      currencyCode: payment.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      currentRemaining: documentAmount(getInvoiceBalance(invoice).remaining),
      ...(invoice._count.paymentLinks > 0 && { pendingPosting: true }),
    };
    if ('cancelledAt' in payment) return { ...document, status: 'cancelled', cancelledAt: payment.cancelledAt };
    return {
      ...document, date: payment.date, amount: documentAmount(payment.amount), method: payment.method,
      ...(payment.balanceUse && { fromCustomerBalance: true }),
      ...(payment.receiptExcessAmount && { excessAmount: documentAmount(payment.receiptExcessAmount) }),
      invoiceTotal: documentAmount(payment.receiptInvoiceTotal ?? invoice.total),
      remainingAfter: payment.receiptRemainingAfter === null ? null : documentAmount(payment.receiptRemainingAfter),
    };
  }

  /**
   * List all payments for a business
   */
  async findAll(businessId: string, includeCancelled = false) {
    const where = { invoice: { businessId, customer: { businessId } } };
    const invoice = { select: historyInvoiceSelect };
    const activeQuery = this.prisma.payment.findMany({
      where, select: { ...paymentViewSelect, bankEntry: { select: { id: true } },
        invoice: { select: { ...historyInvoiceSelect, ...correctionChecks } } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });
    const [payments, cancellations, corrections] = includeCancelled ? await this.prisma.$transaction([
      activeQuery,
      this.prisma.cancelledPayment.findMany({ where, select: {
        id: true, invoiceId: true, amount: true, currencyCode: true, method: true, date: true, note: true, createdAt: true,
        ...receiptAccessSelect, cancelledAt: true, cancelledBy: true, cancellationReason: true, invoice,
      } }),
      this.prisma.auditLog.findMany({
        where: { businessId, resource: 'payment', action: 'correct', id: { startsWith: 'payment-correction:' } },
        select: { resourceId: true, changes: true },
      }),
    ]) : [await activeQuery, [], []];
    const active = payments.map(p => {
      const { bankEntry, invoice, ...summary } = p;
      const { _count, business, customer, ...details } = invoice;
      return { ...paymentView(summary), status: 'active', canCorrect: canCorrect(p), amount: Number(p.amount),
        invoice: { ...details, customer: { name: customer.name }, total: Number(details.total) },
        ...(_count.balanceUses ? { canCancel: false } : {}) };
    });
    if (!cancellations.length) return active;
    const corrected = new Map<string, { invoiceNumber: string; receiptNumber: string }>();
    for (const row of corrections) {
      if (!row.changes) continue;
      const { invoiceNumber, receiptNumber } = JSON.parse(row.changes).correctedTo;
      corrected.set(row.resourceId, { invoiceNumber, receiptNumber });
    }
    const cancelled = cancellations.map(p => ({
      ...paymentView(p), status: 'cancelled', gatewayLinkId: null, amount: Number(p.amount), invoice: { ...p.invoice, total: Number(p.invoice.total) },
      canCorrect: false, ...(corrected.has(p.id) && { correctedTo: corrected.get(p.id) }),
    }));
    return [...active, ...cancelled].sort((a, b) =>
      b.date.getTime() - a.date.getTime() || b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  /**
   * List payments for an invoice
   */
  async findByInvoice(businessId: string, invoiceId: string) {
    // Verify invoice belongs to business
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { _count: { select: { balanceUses: true } } },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const payments = await this.prisma.payment.findMany({
      where: { invoiceId },
      select: paymentViewSelect,
      orderBy: { date: 'desc' },
    });

    return payments.map((p) => ({
      ...paymentView(p),
      ...(invoice._count.balanceUses ? { canCancel: false } : {}),
      amount: Number(p.amount),
      ...(p.amount > BigInt(Number.MAX_SAFE_INTEGER) && { amountExact: p.amount.toString() }),
    }));
  }

  // Recovery is a read, even for a fully paid invoice. Never replay an unconfirmed payment here.
  async findAttempt(businessId: string, invoiceId: string, key: string) {
    const where = { idempotencyKey: key.toLowerCase() };
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: {
        payments: { where, select: paymentViewSelect },
        reversedPaymentRequests: { where, select: { invoiceId: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const [payment] = invoice.payments;
    if (!payment) return { state: invoice.reversedPaymentRequests.length ? 'cancelled' : 'missing' };
    return { state: 'recorded', payment: { ...paymentView(payment), amount: Number(payment.amount) } };
  }

  /**
   * Record a payment for an invoice
   */
  async create(businessId: string, invoiceId: string, data: CreatePaymentDto, recordedBy?: string) {
    if (data.saveExcess === true && !data.idempotencyKey) {
      throw new BadRequestException('Gunakan referensi unik untuk mencatat kelebihan pembayaran.');
    }
    return this.prisma.$transaction(tx => this.recordInTransaction(tx, businessId, invoiceId, data, recordedBy));
  }

  async recordInTransaction(tx: Prisma.TransactionClient, businessId: string, invoiceId: string, data: CreatePaymentDto, recordedBy?: string) {
    if (!Number.isSafeInteger(data.amount) || data.amount < 1) {
      throw new BadRequestException('Payment amount must be a positive integer in minor units');
    }
    const amount = BigInt(data.amount);
    const date = new Date(data.date);
    const key = data.idempotencyKey?.toLowerCase();
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { ...invoiceBalanceSelect, ...receiptPartiesSelect, invoiceNumber: true, status: true,
        _count: { select: { paymentLinks: pendingCount } } },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (key) {
      const where = { invoiceId_idempotencyKey: { invoiceId, idempotencyKey: key } };
      const existing = await tx.payment.findUnique({ where, select: paymentViewSelect });
      if (existing) {
        // Compare the original request even when the owner has since moved the payment.
        const firstChange = existing.cashAccountId && await tx.auditLog.findFirst({
          where: { businessId, resource: 'cash-account', resourceId: existing.id, action: { in: ['assign', 'correct'] } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { action: true, changes: true },
        });
        const originalAccount = firstChange ? (firstChange.action === 'assign' ? null
          : JSON.parse(firstChange.changes!).source.id) : existing.cashAccountId;
        if (existing.amount !== amount || existing.method !== data.method ||
            originalAccount !== (data.cashAccountId ?? null) ||
            Boolean(existing.receiptExcessAmount) !== (data.saveExcess === true) ||
            (existing.receiptExcessAmount && Number(amount - existing.receiptExcessAmount) !== data.expectedRemaining) ||
            existing.date.getTime() !== date.getTime() || existing.note !== (data.note ?? null)) {
          throw new ConflictException('Referensi pembayaran sudah dipakai untuk data pembayaran lain.');
        }
        return { ...paymentView(existing), amount: Number(existing.amount) };
      }
      if (await tx.reversedPaymentRequest.findUnique({ where })) {
        throw new ConflictException('Pembayaran dengan referensi ini sudah dibatalkan.');
      }
    }
    // Bank imports and moves also post through this method. Linking an
    // existing receipt without changing cash needs no new posting.
    requireNoPendingPayment(invoice._count.paymentLinks);
    await assertPeriodOpen(tx, businessId, date);
    await assertCashAccount(tx, businessId, invoice.currencyCode, date, data.cashAccountId);
    const { remaining } = getInvoiceBalance(invoice);
    // Different tabs may submit different keys for the same installment.
    // Check the reviewed balance only after honoring a prior booking.
    if (data.saveExcess !== true && data.expectedRemaining != null &&
        (invoice.status === 'paid' || data.expectedRemaining !== Number(remaining))) {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: 'PAYMENT_BALANCE_CHANGED',
        message: 'Sisa tagihan berubah. Periksa kembali pembayaran sebelum menyimpan.',
      });
    }
    if (invoice.status === 'paid') {
      throw new BadRequestException('Cannot add payment to an already paid invoice');
    }
    if (data.saveExcess === true) {
      if (remaining < 1n || amount <= remaining || !Number.isSafeInteger(data.expectedRemaining) ||
          data.expectedRemaining !== Number(remaining)) {
        throw new ConflictException('Sisa tagihan berubah. Periksa kembali pembagian pembayaran dan saldo pelanggan.');
      }
    } else if (amount > remaining) {
      throw new BadRequestException(`Payment amount exceeds remaining balance (${remaining})`);
    }
    const payment = await tx.payment.create({
      data: {
        ...receiptSnapshot(invoice, remaining, amount),
        invoiceId, date, amount, idempotencyKey: key, cashAccountId: data.cashAccountId,
        currencyCode: invoice.currencyCode, method: data.method, note: data.note,
      }, select: paymentViewSelect,
    });
    await captureIssuedCosts(tx, invoiceId, businessId, invoice.status);
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { status: amount >= remaining ? 'paid' : 'partial' },
    });
    if (recordedBy) {
      await tx.auditLog.create({ data: {
        businessId, userId: recordedBy, action: 'create', resource: 'payment', resourceId: payment.id,
        changes: JSON.stringify({ invoiceId, amount: data.amount, method: data.method,
          cashAccountId: data.cashAccountId,
          ...(amount > remaining && { excessAmount: Number(amount - remaining) }) }),
      } });
    }
    return { ...paymentView(payment), amount: Number(payment.amount) };
  }

  /**
   * Cancel a manual payment and keep its original receipt link as a cancellation notice.
   */
  async cancel(
    businessId: string, invoiceId: string, paymentId: string,
    actor: Pick<CurrentUserData, 'userId' | 'email'>, request: CancelPaymentDto | null,
  ) {
    return this.prisma.$transaction(tx => this.cancelInTransaction(tx, businessId, invoiceId, paymentId, actor, request));
  }

  async cancelInTransaction(
    tx: Prisma.TransactionClient, businessId: string, invoiceId: string, paymentId: string,
    actor: Pick<CurrentUserData, 'userId' | 'email'>, request: CancelPaymentDto | null,
    context: 'cancel' | 'replace' = 'cancel',
  ) {
    const reason = request?.reason;
    if (request !== null && (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500)) {
      throw new BadRequestException('Isi alasan pembatalan, maksimal 500 karakter.');
    }
    const cancellationReason = reason?.trim() ?? null;
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { ...invoiceBalanceSelect, ...receiptPartiesSelect, invoiceNumber: true, status: true,
        _count: { select: { paymentLinks: pendingCount } } },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const where = { id: paymentId, invoiceId };
    const payment = await tx.payment.findUnique({ where });
    if (!payment) {
      if (await tx.cancelledPayment.findUnique({ where, select: { id: true } })) return { success: true };
      throw new NotFoundException('Payment not found');
    }
    const { idempotencyKey, gatewayLinkId, cashAccountId, ...original } = payment;
    requireNoPendingPayment(invoice._count.paymentLinks);
    if (invoice.balanceUses.length || await tx.customerBalanceUse.findUnique({ where: { targetPaymentId: paymentId }, select: { id: true } })) {
      throw new ConflictException('Pembayaran terkait saldo pelanggan yang sudah digunakan dan tidak dapat dibatalkan terpisah.');
    }
    if (await tx.bankAllocation.findUnique({ where: { paymentId }, select: { entryId: true } })) {
      throw new ConflictException('Koreksi pembagian transfer ini melalui Rekonsiliasi Bank.');
    }
    if (gatewayLinkId) throw new BadRequestException('Penerimaan yang telah dikonfirmasi oleh penyedia pembayaran tidak dapat dibatalkan.');
    // Cancellation removes the payment from its original reporting month.
    await assertPeriodOpen(tx, businessId, payment.date);
    const refunds = await tx.salesReturn.aggregate({ where: { businessId, invoiceId, reversedAt: null }, _sum: { refundAmount: true } });
    if ((refunds._sum.refundAmount ?? 0n) > getInvoiceBalance(invoice).totalPaid - payment.amount) {
      throw new ConflictException('Pembayaran ini sudah dipakai untuk pengembalian dana pelanggan.');
    }
    if (invoice.status === 'paid' && getInvoiceBalance(invoice).remaining > 0n) {
      throw new BadRequestException('Rekonsiliasi tagihan lama ini sebelum mengubah pembayaran.');
    }
    const verify = context === 'cancel' ? await guardCashRevision(tx, businessId, cashAccountId) : null;
    await tx.cancelledPayment.create({ data: {
      ...original,
      receiptInvoiceNumber: payment.receiptInvoiceNumber ?? invoice.invoiceNumber,
      receiptBusinessName: payment.receiptBusinessName ?? invoice.business.name,
      receiptCustomerName: payment.receiptCustomerName ?? invoice.customer.name,
      cancelledByUserId: actor.userId, cancelledBy: actor.email, cancellationReason,
    } });
    await tx.payment.delete({ where });
    if (idempotencyKey) {
      await tx.reversedPaymentRequest.create({ data: { invoiceId, idempotencyKey } });
    }

    if (invoice.status === 'partial' || invoice.status === 'paid') {
      const updated = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: invoiceBalanceSelect });
      await tx.invoice.update({ where: { id: invoiceId }, data: { status: statusAfterSettlementChange(updated) } });
    }
    await tx.auditLog.create({ data: {
      businessId, userId: actor.userId, action: 'cancel', resource: 'payment', resourceId: paymentId,
      changes: JSON.stringify({ invoiceId, amount: Number(payment.amount), currencyCode: payment.currencyCode, reason: cancellationReason,
        ...(cashAccountId && { cashAccountId }) }),
    } });
    await verify?.();
    return { success: true };
  }

  /**
   * Get payment summary for an invoice
   */
  async getSummary(businessId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { ...invoiceBalanceSelect, _count: { select: { paymentLinks: pendingCount } } },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const { totalPaid, totalCredited, remaining, overpaid } = getInvoiceBalance(invoice);

    return {
      invoiceId,
      total: Number(invoice.total),
      ...(invoice._count.paymentLinks > 0 && { pendingPosting: true }),
      totalPaid: Number(totalPaid),
      totalCredited: Number(totalCredited),
      currencyCode: invoice.currencyCode,
      remaining: Number(remaining),
      overpaid: Number(overpaid),
      isPaid: remaining === 0n,
      paymentCount: invoice.payments.length,
    };
  }
}
