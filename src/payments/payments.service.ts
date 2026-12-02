import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePaymentDto } from './dto';
import { getInvoiceBalance, invoiceBalanceSelect, statusAfterSettlementChange } from '../invoices/invoice-balance';
import { paymentViewSelect, receiptNumber, receiptPartiesSelect, receiptSnapshot } from './payment-receipt';

@Injectable()
export class PaymentsService {
  constructor(private prisma: PrismaService) {}

  async findPublicReceipt(publicId: string) {
    const missing = () => new NotFoundException('Kuitansi tidak tersedia.');
    if (!/^[a-f0-9]{32}$/.test(publicId)) throw missing();
    const payment = await this.prisma.payment.findUnique({
      where: { receiptPublicId: publicId },
      select: {
        date: true, amount: true, method: true, currencyCode: true, receiptRemainingAfter: true,
        receiptInvoiceNumber: true, receiptBusinessName: true, receiptCustomerName: true, receiptInvoiceTotal: true,
        invoice: { select: {
          ...invoiceBalanceSelect, ...receiptPartiesSelect, publicId: true, invoiceNumber: true,
          currencyMinorUnit: true, status: true,
        } },
      },
    });
    if (!payment || payment.amount <= 0n) throw missing();
    const invoice = payment.invoice;
    if (invoice.status === 'draft' || invoice.businessId !== invoice.customer.businessId ||
        invoice.currencyCode !== payment.currencyCode) throw missing();
    return {
      publicId, receiptNumber: receiptNumber(publicId), invoicePublicId: invoice.publicId,
      invoiceNumber: payment.receiptInvoiceNumber ?? invoice.invoiceNumber,
      businessName: payment.receiptBusinessName ?? invoice.business.name,
      customerName: payment.receiptCustomerName ?? invoice.customer.name,
      date: payment.date, amount: Number(payment.amount), method: payment.method,
      currencyCode: payment.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      invoiceTotal: Number(payment.receiptInvoiceTotal ?? invoice.total),
      remainingAfter: payment.receiptRemainingAfter === null ? null : Number(payment.receiptRemainingAfter),
      currentRemaining: Number(getInvoiceBalance(invoice).remaining),
    };
  }

  /**
   * List all payments for a business
   */
  async findAll(businessId: string) {
    const payments = await this.prisma.payment.findMany({
      where: {
        invoice: { businessId },
      },
      select: {
        ...paymentViewSelect,
        invoice: {
          select: { id: true, invoiceNumber: true, status: true, total: true, currencyCode: true, currencyMinorUnit: true },
        },
      },
      orderBy: { date: 'desc' },
    });

    return payments.map((p) => ({
      ...p,
      amount: Number(p.amount),
      invoice: p.invoice
        ? { ...p.invoice, total: Number(p.invoice.total) }
        : null,
    }));
  }

  /**
   * List payments for an invoice
   */
  async findByInvoice(businessId: string, invoiceId: string) {
    // Verify invoice belongs to business
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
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
      ...p,
      amount: Number(p.amount),
    }));
  }

  /**
   * Record a payment for an invoice
   */
  async create(businessId: string, invoiceId: string, data: CreatePaymentDto, recordedBy?: string) {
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
      select: { ...invoiceBalanceSelect, ...receiptPartiesSelect, invoiceNumber: true, status: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (key) {
      const where = { invoiceId_idempotencyKey: { invoiceId, idempotencyKey: key } };
      const existing = await tx.payment.findUnique({ where, select: paymentViewSelect });
      if (existing) {
        if (existing.amount !== amount || existing.method !== data.method ||
            existing.date.getTime() !== date.getTime() || existing.note !== (data.note ?? null)) {
          throw new ConflictException('Referensi pembayaran sudah dipakai untuk data pembayaran lain.');
        }
        return { ...existing, amount: Number(existing.amount) };
      }
      if (await tx.reversedPaymentRequest.findUnique({ where })) {
        throw new ConflictException('Pembayaran dengan referensi ini sudah dibatalkan.');
      }
    }
    if (invoice.status === 'paid') {
      throw new BadRequestException('Cannot add payment to an already paid invoice');
    }
    const { remaining } = getInvoiceBalance(invoice);
    if (amount > remaining) {
      throw new BadRequestException(`Payment amount exceeds remaining balance (${remaining})`);
    }
    const payment = await tx.payment.create({
      data: {
        ...receiptSnapshot(invoice, remaining, amount),
        invoiceId, date, amount, idempotencyKey: key,
        currencyCode: invoice.currencyCode, method: data.method, note: data.note,
      }, select: paymentViewSelect,
    });
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { status: amount === remaining ? 'paid' : 'partial' },
    });
    if (recordedBy) {
      await tx.auditLog.create({ data: {
        businessId, userId: recordedBy, action: 'create', resource: 'payment', resourceId: payment.id,
        changes: JSON.stringify({ invoiceId, amount: data.amount, method: data.method }),
      } });
    }
    return { ...payment, amount: Number(payment.amount) };
  }

  /**
   * Delete a payment
   */
  async remove(businessId: string, invoiceId: string, paymentId: string) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, businessId },
        select: { ...invoiceBalanceSelect, status: true },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      const payment = await tx.payment.findFirst({ where: { id: paymentId, invoiceId }, select: { gatewayLinkId: true, idempotencyKey: true } });
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.gatewayLinkId) throw new BadRequestException('Penerimaan yang telah dikonfirmasi oleh penyedia pembayaran tidak dapat dihapus.');
      if (invoice.status === 'paid' && getInvoiceBalance(invoice).remaining > 0n) {
        throw new BadRequestException('Rekonsiliasi tagihan lama ini sebelum mengubah pembayaran.');
      }
      await tx.payment.delete({ where: { id: paymentId } });
      if (payment.idempotencyKey) {
        await tx.reversedPaymentRequest.create({ data: { invoiceId, idempotencyKey: payment.idempotencyKey } });
      }

      if (invoice.status === 'partial' || invoice.status === 'paid') {
        const updated = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: invoiceBalanceSelect });
        await tx.invoice.update({ where: { id: invoiceId }, data: { status: statusAfterSettlementChange(updated) } });
      }
      return { success: true };
    });
  }

  /**
   * Get payment summary for an invoice
   */
  async getSummary(businessId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: invoiceBalanceSelect,
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const { totalPaid, totalCredited, remaining, overpaid } = getInvoiceBalance(invoice);

    return {
      invoiceId,
      total: Number(invoice.total),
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
