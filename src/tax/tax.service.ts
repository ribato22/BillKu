import { Injectable } from '@nestjs/common';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { currencyScale } from '../reports/report-currency';
import { exportIssuedTax, issuedTax, TaxFilters } from './issued-tax';

@Injectable()
export class TaxService {
  constructor(private prisma: PrismaService) {}

  async getTaxSummary(businessId: string, options: TaxFilters = {}) {
    const { invoices, period, totalPPN, totalDPP, ...scope } = await issuedTax(this.prisma, businessId, options);
    const monthly = new Map<string, { month: string; count: number; taxAmount: bigint }>();
    const customers = new Map<string, { name: string; npwp: string | null; count: number; taxAmount: bigint }>();
    for (const invoice of invoices) {
      const amount = invoice.taxAmount * currencyScale(invoice.currencyMinorUnit, scope.currencyMinorUnit);
      const month = jakartaDateKey(invoice.issueDate).slice(0, 7);
      const row = monthly.get(month) ?? { month, count: 0, taxAmount: 0n };
      row.count++;
      row.taxAmount += amount;
      monthly.set(month, row);
      const { id, name, npwp } = invoice.customer;
      const buyer = customers.get(id) ?? { name, npwp, count: 0, taxAmount: 0n };
      buyer.count++;
      buyer.taxAmount += amount;
      customers.set(id, buyer);
    }
    return {
      ...scope,
      summary: { totalInvoices: invoices.length, ppnOutputTotal: totalPPN, totalDPP, period },
      monthly: [...monthly.values()].map(row => ({ ...row, taxAmount: documentAmount(row.taxAmount) })),
      byCustomer: [...customers.values()]
        .sort((a, b) => a.taxAmount === b.taxAmount ? a.name.localeCompare(b.name) : a.taxAmount > b.taxAmount ? -1 : 1)
        .map(row => ({ ...row, taxAmount: documentAmount(row.taxAmount) })),
    };
  }

  generateEFakturCSV(businessId: string, options: TaxFilters = {}) {
    return exportIssuedTax(this.prisma, businessId, options, 'items');
  }
}
