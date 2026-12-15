import { InvoicesController } from '../invoices/invoices.controller';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { InvoiceTemplateService } from '../invoices/invoice-template.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationApprovalsController } from '../quotations/quotations.controller';
import { QuotationsService } from '../quotations/quotations.service';
import { PdfService } from './pdf.service';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: class {} }));

function saleReturn(returnNumber: string, creditAmount: bigint, refundAmount: bigint) {
  return {
    returnNumber, businessId: 'shop', currencyCode: 'IDR', createdAt: new Date('2026-12-15T17:00:00Z'),
    publicId: 'proof-key', accessRevokedAt: null as Date | null, accessExpiresAt: null,
    creditAmount, refundAmount, total: creditAmount + refundAmount,
  };
}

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
    balanceUses: [], paymentLinks: [], salesReturns: [] as ReturnType<typeof saleReturn>[], _count: { paymentLinks: 0 },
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

  it('shows each active return and the net payment without applying return credit or refunds twice', async () => {
    const { invoice, invoiceRead, print, downloadInvoice } = setup();
    invoice.creditNotes.push({ ...invoice.creditNotes[0], appliedAmount: 100000n });
    invoice.salesReturns.push(saleReturn('RT-0', 100000n, 0n));
    await downloadInvoice();
    const partial = print.mock.calls[0][0];
    expect(partial).toContain('Nota kredit termasuk retur</td><td>Rp150.000</td>');
    expect(partial).toContain('Sisa tagihan</td><td>Rp600.000</td>');
    expect(partial).not.toContain('Pembayaran setelah pengembalian dana');

    invoice.status = 'paid';
    invoice.creditNotes.push({ ...invoice.creditNotes[0], appliedAmount: 600000n });
    invoice.salesReturns.push(
      { ...saleReturn('RT-1', 600000n, 80000n), accessRevokedAt: new Date() },
      saleReturn('RT-2 & Co', 0n, 20000n),
    );
    await downloadInvoice();
    expect(invoiceRead).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({
      salesReturns: expect.objectContaining({ where: { reversedAt: null } }),
    }) }));
    const html = print.mock.calls[1][0];
    for (const [label, amount] of [
      ['Pembayaran diterima', 'Rp500.000'], ['Nota kredit termasuk retur', 'Rp750.000'],
      ['Dana dikembalikan', 'Rp100.000'], ['Pembayaran setelah pengembalian dana', 'Rp400.000'],
      ['Sisa tagihan', 'Rp0'],
    ]) expect(html).toContain(`${label}</td><td>${amount}</td>`);
    expect(html).toMatch(/RT-1[\s\S]*16 Desember 2026[\s\S]*Rp600\.000[\s\S]*Rp80\.000[\s\S]*Rp680\.000/);
    expect(html).toMatch(/RT-2 &amp; Co[\s\S]*Rp20\.000/);
    expect(html).not.toMatch(/proof-key|Transfer bank|Kelebihan bayar/);
  });

  it('discards a PDF changed mid-render and shows only the replacement until it too is reversed', async () => {
    const { invoice, print, downloadInvoice } = setup();
    invoice.status = 'paid';
    invoice.payments[0].amount = 1200000n;
    invoice.salesReturns.push(saleReturn('RT-original', 0n, 100000n));
    print.mockImplementationOnce(async () => {
      invoice.salesReturns = [saleReturn('RT-replacement', 0n, 60000n)];
      return Buffer.from('outdated');
    });
    await expect(downloadInvoice()).rejects.toMatchObject({ status: 409 });
    await downloadInvoice();
    const corrected = print.mock.calls[1][0];
    expect(corrected).toContain('RT-replacement');
    expect(corrected).toContain('Pembayaran setelah pengembalian dana</td><td>Rp1.140.000</td>');
    expect(corrected).not.toMatch(/RT-original|Nota kredit termasuk retur/);
    invoice.salesReturns = [];
    await downloadInvoice();
    const reversed = print.mock.calls[2][0];
    expect(reversed).toContain('Nota kredit</td><td>Rp50.000</td>');
    expect(reversed).toContain('Sisa tagihan</td><td>Rp0</td>');
    expect(reversed).not.toMatch(/RT-replacement|Dana dikembalikan|Pembayaran setelah pengembalian dana/);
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
