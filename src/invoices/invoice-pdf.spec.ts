import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceTemplateService } from './invoice-template.service';
import { PdfService } from '../pdf/pdf.service';
import type { InvoiceTemplatesService } from '../invoice-templates/invoice-templates.service';

type ExportedInvoice = Parameters<InvoiceTemplateService['generateHtml']>[0];

function sample() {
  return {
    invoiceNumber: 'INV-120', issueDate: new Date('2026-12-11T17:00:00Z'),
    dueDate: new Date('2026-12-15T00:00:00Z'), status: 'partial', businessId: 'shop-1',
    business: {
      name: 'Karsa & Co', address: 'Jakarta', bankName: 'Bank Uji', bankAccountNumber: '01234',
      bankAccountName: 'Karsa & Co', logoUrl: null,
    },
    customer: { name: 'Kedai Sore', address: '<b>Bandung</b>' },
    currencyCode: 'IDR', currencyMinorUnit: 0, currency: { symbol: 'Rp', symbolPosition: 'prefix' },
    items: [{ description: 'Katalog <A5>', qty: 2.5, unitPrice: 500000n, total: 1250000n }],
    subtotal: 1250000n, discountAmount: 50000n, taxRateBps: 1125, taxAmount: 135000n,
    total: 1335000n, totalPaid: 500000n, totalCredited: 85000n, remaining: 750000n,
    overpaid: 0n, notes: 'Baris 1\nBaris 2',
  } as unknown as ExportedInvoice;
}

const standard = new InvoiceTemplateService();

function renderer(defaultHtml?: string) {
  const templates = {
    getDefault: jest.fn(async () => defaultHtml ? { htmlBody: defaultHtml } : null),
    findOne: jest.fn(async () => ({ htmlBody: '<p>{{businessName}} {{remaining}}</p>' })),
  };
  const pdf = new PdfService();
  jest.spyOn(pdf, 'generatePdf').mockImplementation(async html => Buffer.from(html));
  return new InvoicePdfService(templates as unknown as InvoiceTemplatesService, standard, pdf);
}

describe('invoice PDF', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('puts the collectible balance first and preserves stored lines, discounts, tax, payments and credits', () => {
    const html = standard.generateHtml(sample());
    expect(html).toMatch(/Sisa tagihan[\s\S]*Rp750\.000[\s\S]*Deskripsi/);
    expect(html).toContain('Dibayar sebagian');
    expect(html).toContain('Karsa &amp; Co');
    expect(html).toContain('&lt;b&gt;Bandung&lt;/b&gt;');
    expect(html).toContain('Katalog &lt;A5&gt;');
    expect(html).toContain('Baris 1\nBaris 2');
    expect(html).toContain('01234');
    expect(html).toMatch(/2,5[\s\S]*Rp500\.000[\s\S]*Rp1\.250\.000/);
    for (const [label, amount] of [
      ['Diskon', '-Rp50.000'], ['Subtotal setelah diskon', 'Rp1.200.000'],
      ['Pajak (11,25%)', 'Rp135.000'], ['Total', 'Rp1.335.000'],
      ['Pembayaran diterima', 'Rp500.000'], ['Nota kredit', 'Rp85.000'], ['Sisa tagihan', 'Rp750.000'],
    ]) expect(html).toContain(`${label}</td><td>${amount}</td>`);
  });

  it('shows a fully discounted invoice with zero net, tax, total and balance in PDF and CSV', () => {
    const invoice = sample();
    Object.assign(invoice, {
      discountAmount: invoice.subtotal, taxEnabled: true, taxRateBps: 1100, taxAmount: 0n,
      status: 'paid', total: 0n, totalPaid: 0n, totalCredited: 0n, remaining: 0n,
    });
    const html = standard.generateHtml(invoice);
    const csv = standard.generateCsv(invoice);
    expect(html).toContain('Lunas');
    expect(html).not.toContain('Transfer bank');
    expect(html).toContain('Diskon</td><td>-Rp1.250.000</td>');
    for (const label of ['Subtotal setelah diskon', 'Pajak (11%)', 'Total', 'Sisa tagihan']) {
      expect(html).toContain(`${label}</td><td>Rp0</td>`);
    }
    expect(csv).toContain(',,,Diskon,-1250000\n,,,Subtotal setelah diskon,0\n,,,Pajak (11%),0\n,,,TOTAL,0');
    expect(csv).toContain(',,,Sisa tagihan,0');
  });

  it('uses stored minor units for the net subtotal and preserves the recorded tax', () => {
    const invoice = sample();
    Object.assign(invoice, {
      currencyMinorUnit: 3, currencyCode: 'KWD', currency: { symbol: 'KD', symbolPosition: 'suffix', minorUnit: 2 },
      subtotal: 9007199254740998n, discountAmount: 5n, taxRateBps: 1100,
      taxAmount: 990791918021509n, total: 9997991172762502n,
    });
    const html = standard.generateHtml(invoice);
    expect(html).toContain('Subtotal setelah diskon</td><td>9.007.199.254.740,993 KD</td>');
    const csv = standard.generateCsv(invoice);
    expect(csv).toContain(',,,Diskon,-0.005\n,,,Subtotal setelah diskon,9007199254740.993');
    expect(csv).toContain(',,,Pajak (11%),990791918021.509\n,,,TOTAL,9997991172762.502');
  });

  it('keeps spreadsheet formulas literal while preserving quoted multiline descriptions and numeric discounts', () => {
    const invoice = sample();
    invoice.items[0].description = '  =1+2, "Katalog"\nBaru';
    const csv = standard.generateCsv(invoice);
    expect(csv).toContain(`1,"'  =1+2, ""Katalog""\nBaru",2.5,500000,1250000`);
    expect(csv).toContain(',,,Diskon,-50000\n,,,Subtotal setelah diskon,1200000');
    expect(csv).toContain(',,,Pajak (11.25%),135000\n,,,TOTAL,1335000');
    expect(csv).toContain(',,,Mata uang,IDR');
    invoice.currencyCode = '+old,"code"';
    expect(standard.generateCsv(invoice)).toContain(`,,,Mata uang,"'+old,""code"""`);
  });

  it('omits redundant discount and tax lines when neither applied', () => {
    const invoice = sample();
    Object.assign(invoice, {
      taxEnabled: false, taxAmount: 0n, discountAmount: 0n, total: invoice.subtotal, remaining: 665000n,
    });
    const csv = standard.generateCsv(invoice);
    expect(csv).toContain(',,,Subtotal,1250000\n,,,TOTAL,1250000');
    expect(standard.generateHtml(invoice)).not.toMatch(/Diskon|Subtotal setelah diskon|Pajak/);
  });

  it('uses the issuance precision and suffix currency even if the currency definition changes', () => {
    const invoice = sample();
    Object.assign(invoice, {
      currencyMinorUnit: 3, currencyCode: 'KWD', currency: { symbol: 'KD', symbolPosition: 'suffix', minorUnit: 2 },
      remaining: 9007199254740993n,
    });
    const html = standard.generateHtml(invoice);
    expect(html).toContain('KWD');
    expect(html).toContain('9.007.199.254.740,993 KD');
    expect(html).toContain('1.250,000 KD');
  });

  it('considers the whole due day in WIB, regardless of server timezone', () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T16:59:59Z') });
    const html = standard.generateHtml(sample());
    expect(html).toContain('12 Desember 2026');
    expect(html).not.toContain('Terlambat');
    jest.advanceTimersByTime(1000);
    expect(standard.generateHtml(sample())).toContain('Terlambat');
  });

  it('does not invite another transfer for paid, inconsistent or draft invoices', () => {
    const invoice = sample();
    invoice.status = 'draft';
    expect(standard.generateHtml(invoice)).toContain('Draf');
    expect(standard.generateHtml(invoice)).not.toContain('Bank Uji');
    invoice.status = 'paid';
    const review = standard.generateHtml(invoice);
    expect(review).toContain('Hubungi penjual');
    expect(review).not.toMatch(/Sisa tagihan|Bank Uji/);
    Object.assign(invoice, { totalPaid: 1300000n, remaining: 0n, overpaid: 50000n });
    const paid = standard.generateHtml(invoice);
    expect(paid).toContain('Lunas');
    expect(paid).toMatch(/Kelebihan bayar[\s\S]*Rp50\.000/);
    expect(paid).not.toMatch(/Terlambat|Bank Uji/);
  });

  it('keeps saved and explicitly selected templates, adding the legacy settlement table only when missing', async () => {
    const pdf = renderer('<body><h1>Usaha {{businessName}}</h1></body>');
    const saved = (await pdf.render(sample())).toString();
    expect(saved).toMatch(/^<body><h1>Usaha Karsa &amp; Co<\/h1>[\s\S]*Sisa tagihan[\s\S]*Rp750\.000[\s\S]*<\/body>$/);
    expect((await pdf.render(sample(), 'selected')).toString()).toBe('<p>Karsa &amp; Co 750.000</p>');
  });

  it('keeps refund and net paid distinct from invoice credit in owner PDF, saved templates and CSV', async () => {
    const invoice = sample();
    Object.assign(invoice, {
      total: 110000n, totalPaid: 100000n, totalCredited: 10000n, remaining: 0n, status: 'paid',
      salesReturns: [{ returnNumber: 'RT-1', createdAt: new Date(), total: 30000n, refundAmount: 20000n, creditAmount: 10000n }],
    });
    const csv = standard.generateCsv(invoice);
    expect(csv).toContain(',,,Dana dikembalikan,20000\n,,,Pembayaran setelah pengembalian dana,80000');
    expect(csv).toContain(',,,Nota kredit,10000');
    expect(csv).toContain(',,,Sisa tagihan,0');
    const pdf = renderer('<body>Custom</body>');
    for (const html of [standard.generateHtml(invoice), (await pdf.render(invoice)).toString(),
      (await pdf.render(invoice, 'selected')).toString()]) {
      expect(html).toMatch(/Dana dikembalikan[\s\S]*Rp20\.000/);
      expect(html).toMatch(/Pembayaran setelah pengembalian dana[\s\S]*Rp80\.000/);
    }
    Object.assign(invoice, { currencyMinorUnit: 2, totalPaid: 9007199254740995n });
    expect(standard.generateCsv(invoice)).toContain(',,,Pembayaran setelah pengembalian dana,90071992547209.95');
  });

  it('embeds only an available raster logo belonging to the business', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'billku-logo-'));
    const invoice = sample();
    const pdf = renderer();
    try {
      await mkdir(join(folder, 'data', 'logos'), { recursive: true });
      await writeFile(join(folder, 'data', 'logos', 'shop-1.png'), 'logo');
      jest.spyOn(process, 'cwd').mockReturnValue(folder);
      invoice.business.logoUrl = '/api/v1/business/logo/shop-1.png';
      expect((await pdf.render(invoice)).toString()).toContain('src="data:image/png;base64,bG9nbw=="');
      const visual = renderer('<header>{{businessLogo}}</header>{{#items}}<p>{{itemNumber}} {{currencySymbol}} {{unitPrice}} {{currencySymbol}} {{total}}</p>{{/items}}');
      const printed = (await visual.render(invoice)).toString();
      expect(printed).toContain('<header><img src="data:image/png;base64,bG9nbw=="');
      expect(printed).toContain('<p>1 Rp500.000 Rp1.250.000</p>');
      expect(invoice.business.logoUrl).toBe('/api/v1/business/logo/shop-1.png');
      for (const url of ['shop-1.jpg', 'shop-2.png', '../shop-1.png', 'shop-1.svg']) {
        invoice.business.logoUrl = '/api/v1/business/logo/' + url;
        expect((await pdf.render(invoice)).toString()).not.toContain('<img');
        expect((await visual.render(invoice)).toString()).toContain('<header></header>');
      }
    } finally {
      jest.restoreAllMocks();
      await rm(folder, { recursive: true, force: true });
    }
  });
});
