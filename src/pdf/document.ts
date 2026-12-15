import { readFileSync } from 'node:fs';
import { escapeHtml } from './escape-html';

interface DocumentOptions {
  title: string;
  number: string;
  businessName: string;
  logoUrl?: string | null;
  businessAddress?: string | null;
  businessPhone?: string | null;
  businessEmail?: string | null;
  /** Markup assembled by the caller with all document values already escaped. */
  body: string;
}

// Package the same two typefaces as the app. No font requests leave the PDF renderer.
const sans = readFileSync(require.resolve('@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2'), 'base64');
const serif = readFileSync(require.resolve('@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2'), 'base64');

// PdfService supplies the A4 margins.
const styles = `
  @font-face {
    font-family: 'DM Sans'; font-weight: 100 1000;
    src: url(data:font/woff2;base64,${sans}) format('woff2');
  }
  @font-face {
    font-family: 'Instrument Serif'; font-weight: 400;
    src: url(data:font/woff2;base64,${serif}) format('woff2');
  }
  @page {
    @top-right {
      content: "Halaman " counter(page) " / " counter(pages);
      color: #536360; font: 12px Arial, 'Liberation Sans', sans-serif;
    }
  }
  @page :first { @top-right { content: none; } }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    --ink: #152e2c; --teal: #04645b; --muted: #536360; --line: #c7d3cd;
    font: 13px/1.4 'DM Sans', Arial, 'Liberation Sans', sans-serif;
    font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
    max-width: 180mm; margin: 0 auto; color: var(--ink); background: white;
    print-color-adjust: exact; -webkit-print-color-adjust: exact;
  }
  header, .parties, .highlight, footer, .signatures, .parties dl div {
    display: flex; justify-content: space-between; gap: 20px;
  }
  header, .parties, .highlight, tr, .totals, .notes, .signatures, .keep, footer { break-inside: avoid; }
  header { border-bottom: 2px solid var(--ink); padding-bottom: 14px; align-items: center; }
  .issuer { display: flex; align-items: center; gap: 12px; flex: 1; }
  .issuer img { width: 52px; height: 52px; object-fit: contain; }
  .issuer strong { font-size: 18px; }
  header p, .parties p, .notes p { white-space: pre-line; margin-top: 3px; }
  header p, .parties p, dt, footer { color: var(--muted); font-size: 12px; }
  .document-id { max-width: 45%; text-align: right; }
  h1 { font: 400 40px/1.05 'Instrument Serif', Georgia, 'Liberation Serif', serif; letter-spacing: -.03em; }
  .document-id p { font: 13px/1.4 'Courier New', 'Liberation Mono', monospace; color: var(--teal); }
  h2, th { font-size: 11px; text-transform: uppercase; letter-spacing: .09em; color: var(--muted); }
  h2 { margin-bottom: 4px; }
  h3 { font-size: 15px; }
  .parties { margin: 18px 0; }
  .parties > div { flex: 1; }
  .parties dl { width: 40%; }
  .parties dl div + div { margin-top: 4px; }
  dd { text-align: right; font-weight: bold; }
  .highlight { background: #e4f3eb; padding: 12px 16px; align-items: center; }
  .highlight h2, .highlight .settled { color: var(--teal); }
  .highlight strong { font-size: 25px; line-height: 1.2; }
  .highlight > b { text-align: right; max-width: 40%; }
  .partial { color: #834609; }
  .late { color: #a53126; }
  table { border-spacing: 0; width: 100%; table-layout: fixed; text-align: left; }
  .items { margin-top: 14px; }
  .items thead { display: table-header-group; break-inside: avoid; }
  .items th, .items td { padding: 8px 8px 8px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  .items th { border-bottom-color: var(--ink); vertical-align: bottom; }
  .items td { white-space: pre-line; }
  .items .num { text-align: right; }
  .items :is(th, td):last-child { padding-right: 0; font-weight: bold; }
  .totals { margin: 12px 0 0 auto; width: 56%; }
  .totals td { padding: 3px 0; }
  .totals td:last-child { text-align: right; }
  .totals .total td, .totals .balance td {
    padding: 7px 0; border-top: 1px solid var(--ink); font-weight: bold; font-size: 15px;
  }
  .totals .balance td { color: var(--teal); }
  .notes { border-top: 1px solid var(--line); margin-top: 16px; padding-top: 12px; }
  .totals, .notes, .notes h2 { break-after: avoid; }
  .signatures { margin-top: 24px; text-align: center; font-size: 12px; }
  .signatures > div { width: 32%; }
  .signatures > div:only-child { margin-left: auto; }
  .signatures p { border-top: 1px solid var(--line); padding-top: 6px; margin-top: 46px; }
  footer { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 24px; }
`;

type DocumentLine = {
  description: string;
  qty: { toString(): string };
  unitPrice: bigint;
  total: bigint;
};

// Customer links carry the document's saved precision, not today's currency settings.
export function publicCurrency(code: string, minorUnit: number) {
  return { symbol: code === 'IDR' ? 'Rp' : code, symbolPosition: code === 'IDR' ? 'prefix' : 'suffix', minorUnit };
}

export function publicDocumentLine(item: {
  description: string; qty: string | number; unitPrice: number | string; total: number | string;
}): DocumentLine {
  return { description: item.description, qty: item.qty, unitPrice: BigInt(item.unitPrice), total: BigInt(item.total) };
}

export function documentItems(items: DocumentLine[], format: (amount: bigint) => string): string {
  // The stored line totals may use a previous rounding rule. Never reconstruct them from quantity.
  const rows = items.map((item, index) => `
    <tr>
      <td>${index + 1}</td>
      <td>${escapeHtml(item.description)}</td>
      <td class="num">${escapeHtml(item.qty.toString().replace('.', ','))}</td>
      <td class="num">${escapeHtml(format(item.unitPrice))}</td>
      <td class="num">${escapeHtml(format(item.total))}</td>
    </tr>`).join('');

  return `<table class="items">
    <colgroup><col style="width:6%"><col><col style="width:10%"><col style="width:24%"><col style="width:24%"></colgroup>
    <thead><tr>
      <th>No.</th><th>Deskripsi</th><th class="num">Qty</th>
      <th class="num">Harga satuan</th><th class="num">Jumlah</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

export function documentDate(date: Date): string {
  return date.toLocaleDateString('id-ID', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta',
  });
}

export function documentHtml(options: DocumentOptions): string {
  const { businessName, businessAddress, businessPhone, businessEmail, logoUrl, body } = options;
  const contact = [businessPhone, businessEmail].filter(Boolean).join(' · ');
  const title = escapeHtml(options.title);
  const number = escapeHtml(options.number);
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <title>${title} ${number}</title>
  <style>${styles}</style>
</head>
<body>
  <header>
    <div class="issuer">
      ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="">` : ''}
      <div>
        <strong>${escapeHtml(businessName)}</strong>
        ${businessAddress ? `<p>${escapeHtml(businessAddress)}</p>` : ''}
        ${contact ? `<p>${escapeHtml(contact)}</p>` : ''}
      </div>
    </div>
    <div class="document-id"><h1>${title}</h1><p>${number}</p></div>
  </header>
  ${body}
</body>
</html>`;
}
