import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { invoiceAmount } from '../invoices/invoice-money';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { catalogCurrency, currencyScale } from '../reports/report-currency';
import { reportDateRange } from '../reports/report-period';

export type TaxFilters = { from?: string; to?: string; currencyCode?: string; expectedVersion?: string };

function validateFilters({ from, to, currencyCode, expectedVersion }: TaxFilters) {
  for (const value of [from, to]) {
    if (value === undefined) continue;
    // Explicit timestamps keep their timezone. Reject invalid calendar dates
    // before JavaScript can silently roll them into the following month.
    if (typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
      throw new BadRequestException('Gunakan tanggal YYYY-MM-DD atau waktu dengan zona waktu.');
    }
    if (value.length > 10) reportDateRange(value.slice(0, 10));
  }
  if (currencyCode !== undefined && (typeof currencyCode !== 'string' || !/^[a-z]{3}$/i.test(currencyCode))) {
    throw new BadRequestException('Pilih satu mata uang laporan.');
  }
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion))) {
    throw new BadRequestException('Versi pratinjau PPN tidak valid.');
  }
}

// VAT is based on the issued document, independently of collections and refunds.
export async function issuedTax(db: PrismaService, businessId: string, options: TaxFilters) {
  validateFilters(options);
  const issueDate = reportDateRange(options.from, options.to);
  const currency = await catalogCurrency(db, businessId, options.currencyCode ?? 'IDR');
  const invoices = await db.invoice.findMany({
    where: {
      businessId, customer: { businessId }, currencyCode: currency.currencyCode,
      taxEnabled: true, status: { in: ['sent', 'partial', 'paid'] }, issueDate,
    },
    select: {
      id: true, invoiceNumber: true, issueDate: true, subtotal: true, discountAmount: true, taxAmount: true,
      currencyMinorUnit: true, customer: { select: { id: true, name: true, npwp: true, address: true } },
      items: { select: { description: true, qty: true, unitPrice: true, total: true }, orderBy: { id: 'asc' } },
    },
    orderBy: [{ issueDate: 'asc' }, { id: 'asc' }],
  });
  const currencyMinorUnit = invoices.reduce((digits, inv) => Math.max(digits, inv.currencyMinorUnit), currency.currencyMinorUnit);
  const period = { from: options.from ?? null, to: options.to ?? null };
  // Hash all exported values, including names and line details. Never serve a
  // different file after the owner has approved a particular preview.
  const hash = createHash('sha256').update(JSON.stringify([businessId, currency.currencyCode, currencyMinorUnit, period]));
  let totalDPP = 0n, totalPPN = 0n;
  for (const inv of invoices) {
    hash.update(JSON.stringify(inv, (_, value) => typeof value === 'bigint' ? value.toString() : value));
    const factor = currencyScale(inv.currencyMinorUnit, currencyMinorUnit);
    totalDPP += (inv.subtotal - inv.discountAmount) * factor;
    totalPPN += inv.taxAmount * factor;
  }
  const version = hash.digest('hex');
  if (options.expectedVersion !== undefined && options.expectedVersion !== version) {
    throw new ConflictException('Data faktur berubah. Muat ulang pratinjau PPN sebelum mengunduh.');
  }
  return {
    ...currency, currencyMinorUnit, invoices, version, period,
    totalDPP: documentAmount(totalDPP), totalPPN: documentAmount(totalPPN),
  };
}

const header = [
  'FK', 'KD_JENIS_TRANSAKSI', 'FG_PENGGANTI', 'NOMOR_FAKTUR', 'MASA_PAJAK',
  'TAHUN_PAJAK', 'TANGGAL_FAKTUR', 'NPWP', 'NAMA', 'ALAMAT_LENGKAP',
  'JUMLAH_DPP', 'JUMLAH_PPN', 'JUMLAH_PPNBM', 'ID_KETERANGAN_TAMBAHAN',
  'FG_UANG_MUKA', 'UANG_MUKA_DPP', 'UANG_MUKA_PPN', 'UANG_MUKA_PPNBM', 'REFERENSI',
].join(',');

function textCell(value: string) {
  const safe = /^(?:[\t\r\n]|\s*[=+@\-＝＋＠－])/u.test(value) ? "'" + value : value;
  return /[,;"\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

// Allocate rounding in the original precision before formatting in major units.
function cumulativeShare(amount: bigint, amountSoFar: bigint, basis: bigint) {
  return basis === 0n ? 0n : (amount * amountSoFar + basis / 2n) / basis;
}

export async function exportIssuedTax(db: PrismaService, businessId: string, options: TaxFilters, layout: 'invoices' | 'items') {
  const { invoices, ...metadata } = await issuedTax(db, businessId, options);
  const detailed = layout === 'items';
  const lines = detailed ? [] : [header];
  for (const inv of invoices) {
    const [year, month, day] = jakartaDateKey(inv.issueDate).split('-');
    const number = textCell(inv.invoiceNumber);
    const customer = inv.customer;
    const factor = currencyScale(inv.currencyMinorUnit, metadata.currencyMinorUnit);
    const money = (amount: bigint) => invoiceAmount(amount * factor, metadata.currencyMinorUnit, false);
    const dpp = inv.subtotal - inv.discountAmount;
    lines.push([
      'FK', '01', '0', detailed ? '' : number, month, year, [day, month, year].join('/'),
      customer.npwp ? textCell(customer.npwp) : detailed ? '000000000000000' : '',
      textCell(customer.name), customer.address ? textCell(customer.address) : detailed ? '-' : '',
      money(dpp), money(inv.taxAmount), '0', '', '0', '0', '0', '0', number,
    ].join(','));
    if (!detailed) continue;

    let grossSoFar = 0n, discountSoFar = 0n, taxSoFar = 0n;
    for (const item of inv.items) {
      grossSoFar += item.total;
      const discount = cumulativeShare(inv.discountAmount, grossSoFar, inv.subtotal);
      const tax = cumulativeShare(inv.taxAmount, grossSoFar - discount, dpp);
      const itemDiscount = discount - discountSoFar;
      lines.push([
        'OF', '', textCell(item.description), money(item.unitPrice), item.qty.toString(),
        money(item.total), money(itemDiscount), money(item.total - itemDiscount), money(tax - taxSoFar), '0', '0',
      ].join(','));
      discountSoFar = discount;
      taxSoFar = tax;
    }
  }
  return { ...metadata, csv: lines.join('\n'), invoiceCount: invoices.length };
}
