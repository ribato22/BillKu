import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PaymentGatewayConfig, PaymentLink, PaymentMethod, Prisma } from '@prisma/client';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { captureIssuedCosts } from '../invoices/invoice-margin';
import { receiptPartiesSelect, receiptSnapshot } from '../payments/payment-receipt';
import type { PaymentStatus } from './adapters';

type Tx = Prisma.TransactionClient;
type Link = PaymentLink & { config: PaymentGatewayConfig };

export const pendingCount = { where: { pendingPayment: { processedAt: null } } } as const;

export function requireNoPendingPayment(count: number) {
  if (count) throw new ConflictException('Pembayaran Midtrans sudah diterima. Selesaikan pembukuannya terlebih dahulu.');
}

function receiptMethod(type?: string): PaymentMethod {
  if (type === 'qris') return 'qris';
  if (type === 'bank_transfer' || type === 'echannel' || type === 'permata' || type?.endsWith('_va')) return 'transfer';
  if (type === 'gopay' || type === 'shopeepay' || type === 'dana') return 'ewallet';
  return 'other';
}

type PeriodInvoice = {
  status: string; issueDate: Date; business: { closedThrough: string | null }; payments: { date: Date }[];
};

function lockedDate(invoice: PeriodInvoice, paidAt: Date) {
  const dates = [paidAt];
  if (invoice.status === 'draft') {
    dates.push(invoice.issueDate);
    if (invoice.payments.length) dates.push(invoice.payments[0].date);
  }
  return dates.sort((a, b) => a.getTime() - b.getTime()).find(date => isPeriodClosed(invoice.business.closedThrough, date));
}

// The gateway can settle a link after another payment. Record the actual
// funds exactly once, including any overpayment, with the original date.
export async function postOrHold(tx: Tx, link: Link, verified: PaymentStatus, retryBy?: string) {
  const { paidAt, externalId, paymentMethod } = verified;
  if (!paidAt || !Number.isFinite(paidAt.getTime())) {
    throw new ServiceUnavailableException('Tanggal pembayaran Midtrans belum dapat diverifikasi.');
  }
  const { businessId, isSandbox, provider, updatedAt } = link.config;
  const invoice = await tx.invoice.findFirst({
    where: { id: link.invoiceId, businessId, customer: { businessId },
      paymentLinks: { some: { id: link.id, externalId, configId: link.configId, amount: link.amount,
        config: { businessId, provider, isSandbox, updatedAt } } } },
    include: { ...invoiceBalanceRelations, ...receiptPartiesSelect,
      business: { select: { name: true, closedThrough: true } },
      payments: { orderBy: { date: 'asc' }, select: { date: true, amount: true, currencyCode: true } } },
  });
  if (!invoice || invoice.currencyCode !== 'IDR' || invoice.currencyMinorUnit !== 0) {
    throw new ConflictException('Data faktur atau pengaturan Midtrans berubah. Periksa kembali pembayaran.');
  }
  if (lockedDate(invoice, paidAt) && !retryBy) {
    // Persist only verified settlement fields. Do not create a receipt or
    // include this amount in any cash report until the books are reopened.
    await tx.pendingGatewayPayment.create({ data: {
      linkId: link.id, externalId, amount: link.amount, paidAt, paymentMethod, isSandbox,
    } });
    return;
  }
  await assertPeriodOpen(tx, businessId, paidAt);
  const { remaining } = getInvoiceBalance(invoice);
  const payment = await tx.payment.create({ data: {
    ...receiptSnapshot(invoice, remaining, link.amount),
    invoiceId: invoice.id, gatewayLinkId: link.id, amount: link.amount, currencyCode: 'IDR',
    date: paidAt, method: receiptMethod(paymentMethod),
    note: `Paid via ${provider} - ${paymentMethod || 'unknown'} (${externalId})`,
  } });
  await captureIssuedCosts(tx, invoice.id, businessId, invoice.status);
  await tx.invoice.update({ where: { id: invoice.id }, data: { status: link.amount >= remaining ? 'paid' : 'partial' } });
  if (retryBy) await tx.auditLog.create({ data: {
    businessId, userId: retryBy, action: 'retry', resource: 'pending-gateway-payment', resourceId: link.id,
    changes: JSON.stringify({ paymentId: payment.id, invoiceId: invoice.id, paidAt, amount: link.amount.toString(), isSandbox }),
  } });
}

function owner(businessId: string, userId: string) {
  return {
    invoice: { businessId, customer: { businessId }, business: { userId } },
    config: { businessId, provider: 'MIDTRANS' as const },
  };
}

const periodFields = {
  status: true, issueDate: true, business: { select: { closedThrough: true } },
  payments: { select: { date: true }, orderBy: { date: 'asc' }, take: 1 },
} as const;

export async function listPendingPayments(tx: Tx, businessId: string, userId: string) {
  const rows = await tx.pendingGatewayPayment.findMany({
    where: { processedAt: null, link: owner(businessId, userId) },
    include: { link: { select: {
      invoiceId: true, config: { select: { isSandbox: true } },
      invoice: { select: { ...periodFields, invoiceNumber: true, customer: { select: { name: true } } } },
    } } },
    orderBy: [{ paidAt: 'asc' }, { linkId: 'asc' }],
  });
  return rows.map(({ linkId, externalId, amount, paidAt, verifiedAt, isSandbox, link }) => {
    const blocked = lockedDate(link.invoice, paidAt);
    return { linkId, externalId, invoiceId: link.invoiceId, invoiceNumber: link.invoice.invoiceNumber,
      customerName: link.invoice.customer.name, amount: Number(amount), currencyCode: 'IDR', paidAt, verifiedAt, isSandbox,
      lockedMonth: blocked ? jakartaDateKey(blocked).slice(0, 7) : null,
      canRetry: !blocked && isSandbox === link.config.isSandbox };
  });
}

export async function loadPending(tx: Tx, businessId: string, userId: string, linkId: string) {
  const row = await tx.pendingGatewayPayment.findFirst({
    where: { linkId, link: owner(businessId, userId) },
    include: { link: { include: { config: true, invoice: { select: periodFields } } } },
  });
  if (!row) throw new NotFoundException('Pembayaran tertunda tidak ditemukan.');
  if (row.processedAt) return row;
  const { link } = row;
  if (link.status !== 'PAID' || link.paidAt?.getTime() !== row.paidAt.getTime() || link.externalId !== row.externalId ||
      link.amount !== row.amount || link.config.isSandbox !== row.isSandbox) {
    throw new ConflictException('Tautan atau lingkungan Midtrans tidak sesuai dengan pembayaran terverifikasi.');
  }
  const blocked = lockedDate(link.invoice, row.paidAt);
  if (blocked) await assertPeriodOpen(tx, businessId, blocked);
  return row;
}

export async function finishPendingPayment(
  tx: Tx, businessId: string, userId: string, link: Link, verified: PaymentStatus,
) {
  // Re-read the owner, provider environment and period after the network call.
  const row = await loadPending(tx, businessId, userId, link.id);
  if (row.processedAt) return;
  if (verified.status !== 'paid' || verified.currency !== 'IDR' ||
      !Number.isSafeInteger(verified.paidAmount) || BigInt(verified.paidAmount!) !== row.amount ||
      verified.externalId !== row.externalId || verified.paidAt?.getTime() !== row.paidAt.getTime() ||
      (verified.paymentMethod ?? null) !== row.paymentMethod) {
    throw new ConflictException('Status atau rincian Midtrans berbeda dari bukti pembayaran awal.');
  }
  const claimed = await tx.pendingGatewayPayment.updateMany({
    where: { linkId: link.id, processedAt: null }, data: { processedAt: new Date(), processedBy: userId },
  });
  if (claimed.count) await postOrHold(tx, link, verified, userId);
}
