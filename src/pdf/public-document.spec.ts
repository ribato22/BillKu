import { InvoicesController } from '../invoices/invoices.controller';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { InvoiceTemplateService } from '../invoices/invoice-template.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationApprovalsController } from '../quotations/quotations.controller';
import { QuotationsService } from '../quotations/quotations.service';
import { PdfService } from './pdf.service';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: class {} }));

function setup() {
  const buyer = { name: 'Kedai & Co', businessId: 'shop', email: 'private@example.test' };
  const invoice = {
    businessId: 'shop', customerId: 'buyer', status: 'partial', customer: buyer,
    business: { name: 'Studio', address: 'Jakarta', bankName: 'Bank', bankAccountNumber: '1234',
      email: 'hidden@example.test', logoUrl: 'https://example.test/hidden-logo.png' },
    invoiceNumber: 'INV/12"\r\nHeader', issueDate: new Date('2026-12-14T17:00:00Z'), dueDate: new Date('2099-12-21'),
    currencyCode: 'IDR', currencyMinorUnit: 0, subtotal: 1250000n, total: 1250000n,
    taxAmount: 10000n, discountAmount: 10000n, notes: '<img src="https://example.test/logo.png">',
    items: [{ description: 'Katalog', qty: 2.5, unitPrice: 500000n, total: 1250000n }],
    payments: [{ date: new Date(), amount: 500000n, currencyCode: 'IDR', accessRevokedAt: new Date(), accessExpiresAt: null }],
    creditNotes: [{ businessId: 'shop', customerId: 'buyer', status: 'applied', currencyCode: 'IDR', appliedAmount: 50000n }],
    balanceUses: [], paymentLinks: [], salesReturns: [], _count: { paymentLinks: 0 },
  };
  const offer = {
    quotationNumber: 'QUO-17', customerName: 'Kedai <A>', businessName: 'Studio',
    issueDate: '2026-12-15', validUntil: '2099-12-22', currencyCode: 'USD', currencyMinorUnit: 2,
    items: [{ description: 'Jasa', qty: '1.15', unitPrice: '50', total: '57' }], total: '57',
  };
  const link = {
    snapshot: JSON.stringify(offer), revokedAt: null as Date | null, accessExpiresAt: null as Date | null,
    contentVersion: 1, decision: null, quotation: { contentVersion: 2, status: 'sent', customer: buyer, total: 999n },
  };
  const invoiceRead = jest.fn(async (): Promise<typeof invoice | null> => invoice);
  const quoteRead = jest.fn(async () => link);
  const db = { invoice: { findFirst: invoiceRead }, quotationApprovalLink: { findUnique: quoteRead } } as unknown as PrismaService;
  const pdf = new PdfService();
  const print = jest.spyOn(pdf, 'generatePdf').mockResolvedValue(Buffer.from('%PDF-test'));
  const invoices = new InvoicesController(new InvoicesService(db, null!), null!,
    new InvoicePdfService(null!, new InvoiceTemplateService(), pdf), db, null!);
  const quotations = new QuotationApprovalsController(db, new QuotationsService(db, pdf, null!, null!, null!, null!));
  return { invoice, offer, link, invoiceRead, quoteRead, print,
    downloadInvoice: () => invoices.publicPdf('invoice-key'),
    downloadOffer: () => quotations.publicPdf('a'.repeat(43)) };
}

describe('public PDF downloads', () => {
  it('prints only public fields and recalculates collectible amounts on each download', async () => {
    const { invoiceRead, invoice, print, downloadInvoice } = setup();
    const file = await downloadInvoice();
    expect(file.getHeaders()).toMatchObject({ type: 'application/pdf', disposition: 'attachment; filename="invoice-INV-12-Header.pdf"' });
    expect(invoiceRead).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      publicId: 'invoice-key', accessRevokedAt: null, OR: [{ accessExpiresAt: null }, { accessExpiresAt: { gt: expect.any(Date) } }],
    }) }));
    expect(print).toHaveBeenCalledWith(expect.any(String), true);
    const html = print.mock.calls[0][0];
    expect(html).toMatch(/Sisa tagihan[\s\S]*Rp700\.000[\s\S]*Pembayaran diterima[\s\S]*Rp500\.000[\s\S]*Nota kredit[\s\S]*Rp50\.000/);
    expect(html).toContain('Kedai &amp; Co');
    expect(html).toContain('15 Desember 2026');
    expect(html).toContain('1234');
    expect(html).not.toMatch(/<img|private@example|hidden@example|hidden-logo|invoice-key/);
    invoice.status = 'paid';
    invoice.payments[0].amount = 1200000n;
    await downloadInvoice();
    expect(print.mock.calls[1][0]).toContain('Lunas');
    expect(print.mock.calls[1][0]).not.toContain('Transfer bank');
  });

  it('returns the exact shared quotation snapshot, including stored rounding and archive status', async () => {
    const { print, downloadOffer } = setup();
    expect((await downloadOffer()).getHeaders().disposition).toBe('attachment; filename="quotation-QUO-17.pdf"');
    const html = print.mock.calls[0][0];
    expect(html).toContain('Arsip');
    expect(html).toContain('Kedai &lt;A&gt;');
    expect(html).toContain('0,57 USD');
    expect(html).not.toMatch(/9,99 USD|0,58 USD|private@example|Syarat dan ketentuan/);
  });

  it('does not open a browser for a missing, expired, revoked or pending document', async () => {
    const { invoiceRead, invoice, link, offer, print, downloadInvoice, downloadOffer } = setup();
    invoiceRead.mockResolvedValueOnce(null);
    await expect(downloadInvoice()).rejects.toMatchObject({ status: 404 });
    invoice._count.paymentLinks = 1;
    await expect(downloadInvoice()).rejects.toMatchObject({ status: 409 });
    link.revokedAt = new Date();
    await expect(downloadOffer()).rejects.toMatchObject({ status: 404 });
    link.revokedAt = null;
    link.accessExpiresAt = new Date(0);
    await expect(downloadOffer()).rejects.toMatchObject({ status: 404 });
    link.accessExpiresAt = null;
    link.quotation.contentVersion = 1;
    link.snapshot = JSON.stringify({ ...offer, validUntil: '2000-01-01' });
    await expect(downloadOffer()).rejects.toMatchObject({ status: 404 });
    expect(print).not.toHaveBeenCalled();
  });

  it('limits concurrent work and rechecks the balance and link immediately before sending', async () => {
    const { print, invoice, link, downloadInvoice, downloadOffer } = setup();
    print.mockImplementationOnce(async () => {
      await expect(downloadOffer()).rejects.toMatchObject({ status: 429 });
      invoice.payments[0].amount += 100000n;
      return Buffer.from('outdated');
    });
    await expect(downloadInvoice()).rejects.toMatchObject({ status: 409 });
    print.mockImplementationOnce(async () => {
      link.revokedAt = new Date();
      return Buffer.from('revoked');
    });
    await expect(downloadOffer()).rejects.toMatchObject({ status: 404 });
    await expect(downloadInvoice()).resolves.toBeDefined();
    expect(print).toHaveBeenCalledTimes(3);
  });
});
