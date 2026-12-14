import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { PrismaService } from '../prisma/prisma.service';
import { currencyScale, reportCurrency } from '../reports/report-currency';
import { documentAmount as jsonAmount } from '../payments/payment-receipt';
import { reminderDay as jakartaDay } from '../whatsapp/invoice-reminder';

const agingBands = [
  { key: 'current', through: 0, label: '' },
  { key: 'days1_6', through: 6, label: '< 7 days' },
  { key: 'days7_14', through: 14, label: '7-14 days' },
  { key: 'days15_30', through: 30, label: '15-30 days' },
  { key: 'days31_plus', through: Infinity, label: '> 30 days' },
] as const;

export interface AgingBucket {
  label: string;
  count: number;
  totalAmount: number;
  invoiceIds: string[];
}

export interface AgingInvoice {
  id: string;
  invoiceNumber: string;
  customerName: string;
  dueDate: Date;
  daysOverdue: number;
  remaining: number | string;
  invoiceCurrencyMinorUnit?: number;
}

export interface CustomerBalance {
  customerId: string;
  customerName: string;
  invoiceCount: number;
  remainingAmount: number;
  remainingAmountExact?: string;
  oldestDueDate: Date;
}

@Injectable()
export class ReceivablesService {
  constructor(private prisma: PrismaService) {}

  async getOpenInvoices(businessId: string, currencyCode: string, digits: number) {
    const { invoices } = await this.getOpenLedger(businessId, currencyCode, digits);
    return invoices.map(invoice => ({ ...invoice, remaining: jsonAmount(invoice.remaining) }));
  }

  private async getOpenLedger(businessId: string, currencyCode: string, digits: number) {
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, customer: { businessId }, currencyCode, status: { in: ['sent', 'partial'] } },
      orderBy: [{ dueDate: 'asc' }, { invoiceNumber: 'asc' }, { id: 'asc' }],
      select: {
        id: true, invoiceNumber: true, dueDate: true, total: true, taxAmount: true, currencyMinorUnit: true,
        customer: { select: { id: true, name: true } },
        paymentLinks: { ...pendingCount, select: { amount: true } },
        businessId: true, customerId: true, currencyCode: true, ...invoiceBalanceRelations,
      },
    });
    const today = jakartaDay(new Date(Date.now()));
    let pendingAmount = 0n, pendingCountInvoices = 0;
    const collectible = invoices.flatMap(invoice => {
      const { remaining } = getInvoiceBalance(invoice);
      if (remaining === 0n) return [];
      const scale = currencyScale(invoice.currencyMinorUnit, digits);
      // Pause collection for the entire document, even for a partial settlement.
      // Display only the verified amount separately until the owner posts it.
      if (invoice.paymentLinks.length) {
        pendingCountInvoices++;
        for (const link of invoice.paymentLinks) pendingAmount += link.amount * scale;
        return [];
      }
      return [{
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customer: invoice.customer, dueDate: invoice.dueDate,
        total: jsonAmount(invoice.total * scale),
        taxAmount: jsonAmount(invoice.taxAmount * scale),
        remaining: remaining * scale,
        ...(scale !== 1n && { invoiceCurrencyMinorUnit: invoice.currencyMinorUnit }),
        daysOverdue: Math.max(0, today - jakartaDay(invoice.dueDate)),
      }];
    });
    return { invoices: collectible, pendingPosting: pendingCountInvoices
      ? { invoiceCount: pendingCountInvoices, amount: jsonAmount(pendingAmount) } : undefined };
  }

  async getSummary(businessId: string, requested?: string) {
    const currency = await reportCurrency(this.prisma, businessId, requested);
    const [{ invoices, pendingPosting }, paidInvoices] = await Promise.all([
      this.getOpenLedger(businessId, currency.currencyCode, currency.currencyMinorUnit),
      this.prisma.invoice.findMany({
          where: { businessId, customer: { businessId }, currencyCode: currency.currencyCode, status: 'paid',
            paymentLinks: { none: pendingCount.where } },
        select: {
          id: true, invoiceNumber: true, businessId: true, customerId: true, currencyCode: true, currencyMinorUnit: true,
          customer: { select: { name: true } }, total: true, ...invoiceBalanceRelations,
        },
        orderBy: [{ issueDate: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const reconciliation = paidInvoices.flatMap(invoice => {
      const balance = getInvoiceBalance(invoice);
      const scale = currencyScale(invoice.currencyMinorUnit, currency.currencyMinorUnit);
      return balance.remaining > 0n ? [{
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
        total: jsonAmount(invoice.total * scale), totalPaid: jsonAmount(balance.totalPaid * scale),
        totalCredited: jsonAmount(balance.totalCredited * scale), remaining: jsonAmount(balance.remaining * scale),
      }] : [];
    });
    let totalOutstanding = 0n;
    let totalOverdue = 0n;
    let overdueCount = 0;
    const customers = new Map<string, Omit<CustomerBalance, 'remainingAmount'> & { remainingAmount: bigint }>();

    for (const invoice of invoices) {
      totalOutstanding += invoice.remaining;

      if (invoice.daysOverdue > 0) {
        totalOverdue += invoice.remaining;
        overdueCount++;
      }
      const customer = customers.get(invoice.customer.id) ?? {
        customerId: invoice.customer.id,
        customerName: invoice.customer.name,
        oldestDueDate: invoice.dueDate,
        invoiceCount: 0,
        remainingAmount: 0n,
      };
      customer.invoiceCount++;
      customer.remainingAmount += invoice.remaining;
      if (invoice.dueDate < customer.oldestDueDate) customer.oldestDueDate = invoice.dueDate;
      customers.set(customer.customerId, customer);
    }

    return {
      ...(pendingPosting && { pendingPosting }),
      totalOutstanding: jsonAmount(totalOutstanding),
      totalOverdue: jsonAmount(totalOverdue),
      totalCurrent: jsonAmount(totalOutstanding - totalOverdue),
      invoiceCount: invoices.length,
      overdueCount,
      customerCount: customers.size,
      topDebtors: [...customers.values()]
        .sort((a, b) => Number(b.remainingAmount - a.remainingAmount) || a.customerId.localeCompare(b.customerId))
        .slice(0, 5)
        .map(customer => {
          const amount = jsonAmount(customer.remainingAmount);
          return { ...customer, remainingAmount: Number(customer.remainingAmount),
            ...(typeof amount === 'string' && { remainingAmountExact: amount }) };
        }),
      ...currency, reconciliation,
    };
  }

  async getAging(businessId: string, requested?: string, details = false) {
    const currency = await reportCurrency(this.prisma, businessId, requested);
    const { invoices } = await this.getOpenLedger(businessId, currency.currencyCode, currency.currencyMinorUnit);

    const groups = agingBands.map(({ key }) => ({ key, count: 0, totalAmount: 0n, invoices: [] as AgingInvoice[] }));
    for (const { id, invoiceNumber, customer, dueDate, daysOverdue, remaining, invoiceCurrencyMinorUnit } of invoices) {
      const index = agingBands.findIndex(band => daysOverdue <= band.through);
      const group = groups[index];
      group.invoices.push({ id, invoiceNumber, customerName: customer.name, dueDate, daysOverdue, remaining: jsonAmount(remaining),
        ...(invoiceCurrencyMinorUnit != null && { invoiceCurrencyMinorUnit }) });
      group.count++;
      group.totalAmount += remaining;
    }
    // The original API returns only overdue groups and identifies their invoices by ID.
    const buckets: AgingBucket[] = groups.slice(1).map((group, index) => ({
      label: agingBands[index + 1].label, count: group.count, totalAmount: Number(group.totalAmount),
      invoiceIds: group.invoices.map(invoice => invoice.id),
    }));
    return { ...currency, buckets, ...(details && {
      groups: groups.map(group => ({ ...group, totalAmount: jsonAmount(group.totalAmount) })),
    }) };
  }

  async reopen(businessId: string, userId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      const invoice = await tx.invoice.findFirst({
        where: { id, businessId, business: { userId } },
        include: { ...invoiceBalanceRelations, _count: { select: { paymentLinks: pendingCount } } },
      });
      if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
      requireNoPendingPayment(invoice._count.paymentLinks);
      const { totalPaid, totalCredited, remaining } = getInvoiceBalance(invoice);
      const status = totalPaid + totalCredited > 0n ? 'partial' : 'sent';
      if (remaining === 0n) throw new BadRequestException('Faktur telah tertutup oleh pembayaran atau kredit.');
      if (invoice.status === status) return { id, status };
      if (invoice.status !== 'paid') throw new BadRequestException('Faktur tidak memerlukan rekonsiliasi.');
      await tx.invoice.update({ where: { id }, data: { status } });
      await tx.auditLog.create({ data: {
        businessId, userId, action: 'STATUS_CHANGE', resource: 'invoice', resourceId: id,
        changes: JSON.stringify({ from: 'paid', to: status, reason: 'owner_reconciliation', remaining: remaining.toString() }),
      } });
      return { id, status };
    });
  }
}
