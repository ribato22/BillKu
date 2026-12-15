import { escapeHtml } from '../pdf/escape-html';
import { documentDate, documentHtml, documentItems, publicCurrency, publicDocumentLine } from '../pdf/document';
import { jakartaDay } from '../common/jakarta-calendar';
import { Injectable } from '@nestjs/common';
import type { InvoicesService } from './invoices.service';
import { invoiceAmount, invoiceMoney } from './invoice-money';

type InvoiceWithRelations = Awaited<ReturnType<InvoicesService['findOneForExport']>>;
type CustomerInvoice = Awaited<ReturnType<InvoicesService['findByPublicId']>>;

function customerLayout(invoice: CustomerInvoice) {
  const bank = invoice.bankTransfer;
  return {
    invoiceNumber: invoice.invoiceNumber, status: invoice.status, notes: invoice.notes,
    issueDate: invoice.issueDate, dueDate: invoice.dueDate,
    customer: { name: invoice.customer.name, address: null, phone: null, email: null },
    business: {
      name: invoice.business.name, address: invoice.business.address, phone: null, email: null, logoUrl: null,
      bankName: bank?.bankName, bankAccountName: bank?.accountName, bankAccountNumber: bank?.accountNumber,
    },
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
    currency: publicCurrency(invoice.currencyCode, invoice.currencyMinorUnit),
    items: invoice.items.map(publicDocumentLine), subtotal: BigInt(invoice.subtotal),
    discountAmount: BigInt(invoice.discountAmount), taxRateBps: null, taxAmount: BigInt(invoice.taxAmount),
    total: BigInt(invoice.total), totalPaid: BigInt(invoice.totalPaid), totalCredited: BigInt(invoice.totalCredited),
    remaining: BigInt(invoice.remaining), overpaid: BigInt(invoice.overpaid),
  };
}

@Injectable()
export class InvoiceTemplateService {
  settlementHtml(invoice: InvoiceWithRelations): string {
    const entries: [string, bigint][] = [
      ['Pembayaran diterima', invoice.totalPaid], ['Nota kredit', invoice.totalCredited], ['Sisa tagihan', invoice.remaining],
    ];
    return '<table style="margin-left:auto;width:300px">' + entries.map(([label, amount]) =>
      '<tr><td style="padding:5px 0">' + label + '</td><td style="text-align:right">' +
      escapeHtml(invoiceMoney(invoice, amount)) + '</td></tr>').join('') + '</table>';
  }

  generateHtml(invoice: InvoiceWithRelations): string {
    return this.invoiceHtml(invoice);
  }

  generatePublicHtml(invoice: CustomerInvoice): string {
    return this.invoiceHtml(customerLayout(invoice), invoice.salesReturns);
  }

  private invoiceHtml(
    invoice: InvoiceWithRelations | ReturnType<typeof customerLayout>,
    returns: CustomerInvoice['salesReturns'] = [],
  ): string {
    const { business, customer, status, remaining } = invoice;
    const money = (amount: bigint) => escapeHtml(invoiceMoney(invoice, amount));
    const draft = status === 'draft';
    // A legacy manual settlement can still have an unmatched amount. Mirror the public invoice.
    const review = status === 'paid' && remaining > 0n;
    const collectible = !draft && status !== 'paid' && remaining > 0n;
    const overdue = collectible && jakartaDay(invoice.dueDate) < jakartaDay(new Date());
    const statusLabel = { draft: 'Draf', sent: 'Diterbitkan', partial: 'Dibayar sebagian', paid: 'Lunas' }[status];
    const tone = overdue ? 'late' : status === 'partial' ? 'partial' : status === 'paid' ? 'settled' : '';
    const highlight = review
      ? '<p>Penjual telah menandai faktur ini lunas. Hubungi penjual untuk rincian pembayarannya.</p>'
      : `<div><h2>${draft ? 'Total draf' : 'Sisa tagihan'}</h2>
           <strong>${money(draft ? invoice.total : remaining)}</strong></div>
         <b class="${tone}">${statusLabel}${overdue ? ' · Terlambat' : ''}</b>`;

    const line = (label: string, amount: bigint, style = '') =>
      `<tr class="${style}"><td>${label}</td><td>${amount < 0n ? '-' + money(-amount) : money(amount)}</td></tr>`;
    const rate = invoice.taxRateBps === null ? null : (invoice.taxRateBps / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 });
    // The invoice balance already includes return credits. Cash refunds only reduce the net payment shown here.
    const creditLabel = returns.some(row => BigInt(row.creditAmount) > 0n) ? 'Nota kredit termasuk retur' : 'Nota kredit';
    const refunded = returns.reduce((sum, row) => sum + BigInt(row.refundAmount), 0n);
    const totals = [
      line('Subtotal', invoice.subtotal),
      invoice.discountAmount > 0n && line('Diskon', -invoice.discountAmount),
      invoice.taxAmount > 0n && line(rate === null ? 'Pajak' : `Pajak (${rate}%)`, invoice.taxAmount),
      line('Total', invoice.total, 'total'),
      !draft && line('Pembayaran diterima', invoice.totalPaid),
      invoice.totalCredited > 0n && line(creditLabel, invoice.totalCredited),
      refunded > 0n && line('Dana dikembalikan', refunded),
      refunded > 0n && line('Pembayaran setelah pengembalian dana', invoice.totalPaid - refunded),
      !draft && !review && line('Sisa tagihan', remaining, 'balance'),
      invoice.overpaid > 0n && line('Kelebihan bayar', invoice.overpaid),
    ].filter(Boolean).join('');

    const returnTable = returns.length ? `<table class="items">
      <thead><tr>
        <th>No. retur</th><th>Tanggal retur</th><th class="num">Pengurang tagihan</th>
        <th class="num">Dana dikembalikan</th><th class="num">Nilai retur</th>
      </tr></thead>
      <tbody>${returns.map(row => `<tr>
        <td>${escapeHtml(row.returnNumber)}</td><td>${documentDate(row.createdAt)}</td>
        <td class="num">${money(BigInt(row.creditAmount))}</td>
        <td class="num">${money(BigInt(row.refundAmount))}</td>
        <td class="num">${money(BigInt(row.total))}</td>
      </tr>`).join('')}</tbody>
    </table>` : '';

    const bank = collectible && business.bankName && business.bankAccountNumber
      ? `<section class="notes">
          <h2>Transfer bank</h2>
          <p>${escapeHtml(business.bankName)} · <strong>${escapeHtml(business.bankAccountNumber)}</strong>${
            business.bankAccountName ? ' · a.n. ' + escapeHtml(business.bankAccountName) : ''
          }</p>
        </section>`
      : '';

    return documentHtml({
      title: 'Faktur',
      number: invoice.invoiceNumber,
      businessName: business.name,
      businessAddress: business.address,
      businessPhone: business.phone,
      businessEmail: business.email,
      logoUrl: business.logoUrl,
      body: `
        <section class="parties">
          <div>
            <h2>Ditagihkan kepada</h2>
            <h3>${escapeHtml(customer.name)}</h3>
            ${customer.address ? `<p>${escapeHtml(customer.address)}</p>` : ''}
            ${customer.phone ? `<p>${escapeHtml(customer.phone)}</p>` : ''}
            ${customer.email ? `<p>${escapeHtml(customer.email)}</p>` : ''}
          </div>
          <dl>
            <div><dt>Tanggal terbit</dt><dd>${documentDate(invoice.issueDate)}</dd></div>
            <div><dt>Jatuh tempo</dt><dd>${documentDate(invoice.dueDate)}</dd></div>
            <div><dt>Mata uang</dt><dd>${escapeHtml(invoice.currencyCode)}</dd></div>
          </dl>
        </section>
        <section class="highlight">${highlight}</section>
        ${documentItems(invoice.items, amount => invoiceMoney(invoice, amount))}
        <table class="totals"><tbody>${totals}</tbody></table>
        ${returnTable}
        ${bank}
        ${invoice.notes ? `<section class="notes"><h2>Catatan</h2><p>${escapeHtml(invoice.notes)}</p></section>` : ''}
        <div class="keep">
          <div class="signatures">
            <div>Penerima<p>Tanda tangan dan nama</p></div>
            <div>Hormat kami<p>${escapeHtml(business.name)}</p></div>
          </div>
          <footer><span>Terima kasih atas kepercayaan Anda.</span><span>${escapeHtml(invoice.invoiceNumber)} · billku.id</span></footer>
        </div>`,
    });
  }

  generateCsv(invoice: InvoiceWithRelations): string {
    const decimal = (value: bigint) => invoiceAmount(value, invoice.currencyMinorUnit, false);
    const headers = ['No', 'Deskripsi', 'Qty', 'Harga Satuan', 'Jumlah'];
    const rows = invoice.items.map((item, index) => [
      index + 1,
      `"${item.description.replace(/"/g, '""')}"`,
      item.qty.toString(),
      decimal(item.unitPrice),
      decimal(item.total),
    ]);

    // Add summary rows
    rows.push([]);
    rows.push(['', '', '', 'Subtotal', decimal(invoice.subtotal)]);
    if (Number(invoice.discountAmount) > 0) {
      rows.push(['', '', '', 'Diskon', decimal(-invoice.discountAmount)]);
    }
    if (Number(invoice.taxAmount) > 0) {
      rows.push(['', '', '', `Pajak (${Number(invoice.taxRateBps) / 100}%)`, decimal(invoice.taxAmount)]);
    }
    rows.push(['', '', '', 'TOTAL', decimal(invoice.total)]);

    rows.push(['', '', '', 'Pembayaran diterima', decimal(invoice.totalPaid)]);
    rows.push(['', '', '', 'Nota kredit', decimal(invoice.totalCredited)]);
    rows.push(['', '', '', 'Sisa tagihan', decimal(invoice.remaining)]);
    rows.push(['', '', '', 'Mata uang', invoice.currencyCode]);

    const csvContent = [headers.join(','), ...rows.map((row) => row.join(','))].join('\n');

    // BOM for Excel UTF-8 compatibility
    return '\ufeff' + csvContent;
  }
}
