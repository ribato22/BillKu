import { Injectable, NotFoundException } from '@nestjs/common';
import { prepareTemplate, uploadedLogo } from '../pdf/business-logo';
import type { InvoicesService } from './invoices.service';
import { InvoiceTemplatesService } from '../invoice-templates/invoice-templates.service';
import { InvoiceTemplateService } from './invoice-template.service';
import { PdfService } from '../pdf/pdf.service';
import { documentDate } from '../pdf/document';
import { invoiceAmount, invoiceMoney } from './invoice-money';
import { requireNoPendingPayment } from '../payment-gateway/pending-payment';

type InvoiceForPdf = Awaited<ReturnType<InvoicesService['findOneForExport']>>;

@Injectable()
export class InvoicePdfService {
  constructor(private readonly templates: InvoiceTemplatesService, private readonly standard: InvoiceTemplateService, private readonly pdf: PdfService) {}

  renderPublic(read: () => ReturnType<InvoicesService['findByPublicId']>) {
    return this.pdf.publicDocument(async () => {
      const invoice = await read();
      requireNoPendingPayment(invoice.pendingPosting ? 1 : 0);
      return invoice;
    }, invoice => ({ html: this.standard.generatePublicHtml(invoice), name: 'invoice-' + invoice.invoiceNumber }));
  }

  async render(invoice: InvoiceForPdf, templateId?: string): Promise<Buffer> {
    const template = templateId
      ? await this.templates.findOne(invoice.businessId, templateId).catch(err => { if (err instanceof NotFoundException) return null; throw err; })
      : await this.templates.getDefault(invoice.businessId);
    if (!template?.htmlBody) {
      const business = { ...invoice.business, logoUrl: await uploadedLogo(invoice) };
      return this.pdf.generatePdf(this.standard.generateHtml({ ...invoice, business }));
    }
    let html = await prepareTemplate(template.htmlBody, invoice);
    const summary = this.standard.settlementHtml(invoice, html.includes('{{remaining}}'));
    if (summary) {
      html = /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, () => summary + '</body>') : html + summary;
    }
    return this.pdf.generateInvoicePdf(html, this.buildInvoiceVariables(invoice));
  }

  private buildInvoiceVariables(invoice: InvoiceForPdf): Record<string, string> {
    const formatCurrency = (amount: bigint) => invoiceAmount(amount, invoice.currencyMinorUnit);

    const items = invoice.items.map((item, index) => ({
      itemNumber: String(index + 1),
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
      issueDate: documentDate(invoice.issueDate),
      dueDate: documentDate(invoice.dueDate),
      customerName: invoice.customer?.name || '',
      customerAddress: invoice.customer?.address || '',
      customerEmail: invoice.customer?.email || '',
      customerPhone: invoice.customer?.phone || '',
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
