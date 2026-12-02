import { Injectable, NotFoundException } from '@nestjs/common';
import type { InvoicesService } from './invoices.service';
import { InvoiceTemplatesService } from '../invoice-templates/invoice-templates.service';
import { InvoiceTemplateService } from './invoice-template.service';
import { PdfService } from '../pdf/pdf.service';
import { invoiceAmount, invoiceMoney } from './invoice-money';

type InvoiceForPdf = Awaited<ReturnType<InvoicesService['findOneForExport']>>;

@Injectable()
export class InvoicePdfService {
  constructor(private readonly templates: InvoiceTemplatesService, private readonly standard: InvoiceTemplateService, private readonly pdf: PdfService) {}

  async render(invoice: InvoiceForPdf, templateId?: string): Promise<Buffer> {
    const template = templateId
      ? await this.templates.findOne(invoice.businessId, templateId).catch(err => { if (err instanceof NotFoundException) return null; throw err; })
      : await this.templates.getDefault(invoice.businessId);
    if (!template?.htmlBody) return this.pdf.generatePdf(this.standard.generateHtml(invoice));
    let html = template.htmlBody;
    if (!html.includes('{{remaining}}')) {
      const summary = this.standard.settlementHtml(invoice);
      html = /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, () => summary + '</body>') : html + summary;
    }
    return this.pdf.generateInvoicePdf(html, this.buildInvoiceVariables(invoice));
  }

  private buildInvoiceVariables(invoice: InvoiceForPdf): Record<string, string> {
    const formatCurrency = (amount: bigint) => invoiceAmount(amount, invoice.currencyMinorUnit);

    const formatDate = (date: Date) =>
      new Date(date).toLocaleDateString('id-ID', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });

    const items = invoice.items.map(item => ({
      description: item.description,
      qty: item.qty.toString(),
      unitPrice: invoiceMoney(invoice, item.unitPrice),
      total: invoiceMoney(invoice, item.total),
    }));

    return {
      businessName: invoice.business?.name || '',
      businessAddress: invoice.business?.address || '',
      businessPhone: invoice.business?.phone || '',
      businessEmail: invoice.business?.email || '',
      invoiceNumber: invoice.invoiceNumber,
      issueDate: formatDate(invoice.issueDate),
      dueDate: formatDate(invoice.dueDate),
      customerName: invoice.customer?.name || '',
      customerAddress: invoice.customer?.address || '',
      customerEmail: invoice.customer?.email || '',
      currencySymbol: invoice.currency?.symbol || 'Rp',
      subtotal: formatCurrency(invoice.subtotal),
      taxAmount: formatCurrency(invoice.taxAmount),
      discount: formatCurrency(invoice.discountAmount),
      grandTotal: formatCurrency(invoice.total),
      notes: invoice.notes ?? "",
      totalPaid: formatCurrency(invoice.totalPaid),
      totalCredited: formatCurrency(invoice.totalCredited),
      remaining: formatCurrency(invoice.remaining),
      bankName: invoice.business?.bankName || '',
      bankAccountNumber: invoice.business?.bankAccountNumber || '',
      bankAccountName: invoice.business?.bankAccountName || '',
      __items_json: JSON.stringify(items),
    };
  }
}
