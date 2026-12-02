import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { PrismaService } from '../prisma/prisma.service';
import { reportCurrency } from '../reports/report-currency';

export interface AgingBucket {
  label: string;
  count: number;
  totalAmount: number;
  invoiceIds: string[];
}

export interface CustomerBalance {
  customerId: string;
  customerName: string;
  invoiceCount: number;
  remainingAmount: number;
  oldestDueDate: Date;
}

@Injectable()
export class ReceivablesService {
  constructor(private prisma: PrismaService) {}

  async getOpenInvoices(businessId: string, currencyCode: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, customer: { businessId }, currencyCode, status: { in: ['sent', 'partial'] } },
      select: {
        id: true, invoiceNumber: true, dueDate: true, total: true, taxAmount: true,
        customer: { select: { id: true, name: true } },
        businessId: true, customerId: true, currencyCode: true, ...invoiceBalanceRelations,
      },
    });
    // Invoice due dates are stored as UTC calendar dates.
    const dayMs = 86_400_000;
    const today = Math.floor(Date.now() / dayMs);
    return invoices.flatMap(invoice => {
      const { remaining } = getInvoiceBalance(invoice);
      if (remaining === 0n) return [];
      return [{
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customer: invoice.customer, dueDate: invoice.dueDate,
        total: Number(invoice.total),
        taxAmount: Number(invoice.taxAmount),
        remaining: Number(remaining),
        daysOverdue: Math.max(0, today - Math.floor(invoice.dueDate.getTime() / dayMs)),
      }];
    });
  }

  async getSummary(businessId: string, requested?: string) {
    const currency = await reportCurrency(this.prisma, businessId, requested);
    const [invoices, paidInvoices] = await Promise.all([
      this.getOpenInvoices(businessId, currency.currencyCode),
      this.prisma.invoice.findMany({
          where: { businessId, customer: { businessId }, currencyCode: currency.currencyCode, status: 'paid' },
        select: {
          id: true, invoiceNumber: true, businessId: true, customerId: true, currencyCode: true,
          customer: { select: { name: true } }, total: true, ...invoiceBalanceRelations,
        },
        orderBy: [{ issueDate: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const reconciliation = paidInvoices.flatMap(invoice => {
      const balance = getInvoiceBalance(invoice);
      return balance.remaining > 0n ? [{
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
        total: Number(invoice.total), totalPaid: Number(balance.totalPaid),
        totalCredited: Number(balance.totalCredited), remaining: Number(balance.remaining),
      }] : [];
    });
    let totalOutstanding = 0;
    let totalOverdue = 0;
    let overdueCount = 0;
    const customers = new Map<string, CustomerBalance>();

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
        remainingAmount: 0,
      };
      customer.invoiceCount++;
      customer.remainingAmount += invoice.remaining;
      if (invoice.dueDate < customer.oldestDueDate) customer.oldestDueDate = invoice.dueDate;
      customers.set(customer.customerId, customer);
    }

    return {
      totalOutstanding,
      totalOverdue,
      totalCurrent: totalOutstanding - totalOverdue,
      invoiceCount: invoices.length,
      overdueCount,
      customerCount: customers.size,
      topDebtors: [...customers.values()]
        .sort((a, b) => b.remainingAmount - a.remainingAmount || a.customerId.localeCompare(b.customerId))
        .slice(0, 5),
      ...currency, reconciliation,
    };
  }

  /**
   * Get aging buckets for receivables
   * Buckets: <7 days, 7-14 days, 15-30 days, >30 days overdue
   */
  async getAging(businessId: string, requested?: string) {
    const currency = await reportCurrency(this.prisma, businessId, requested);
    const invoices = await this.getOpenInvoices(businessId, currency.currencyCode);

    const buckets: AgingBucket[] = [
      { label: '< 7 days', count: 0, totalAmount: 0, invoiceIds: [] },
      { label: '7-14 days', count: 0, totalAmount: 0, invoiceIds: [] },
      { label: '15-30 days', count: 0, totalAmount: 0, invoiceIds: [] },
      { label: '> 30 days', count: 0, totalAmount: 0, invoiceIds: [] },
    ];

    for (const invoice of invoices) {
      const { daysOverdue, remaining } = invoice;
      if (daysOverdue === 0) continue;

      let bucketIndex: number;
      if (daysOverdue < 7) {
        bucketIndex = 0;
      } else if (daysOverdue <= 14) {
        bucketIndex = 1;
      } else if (daysOverdue <= 30) {
        bucketIndex = 2;
      } else {
        bucketIndex = 3;
      }

      buckets[bucketIndex].count++;
      buckets[bucketIndex].totalAmount += remaining;
      buckets[bucketIndex].invoiceIds.push(invoice.id);
    }

    return { ...currency, buckets };
  }

  async reopen(businessId: string, userId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      const invoice = await tx.invoice.findFirst({
        where: { id, businessId, business: { userId } }, include: invoiceBalanceRelations,
      });
      if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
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
