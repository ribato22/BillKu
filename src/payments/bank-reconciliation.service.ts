import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { BankStatementEntry, Prisma } from '@prisma/client';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { PrismaService } from '../prisma/prisma.service';
import { type BankMapping, minorAmount, parseBankCsv } from './bank-csv';
import { receiptNumber } from './payment-receipt';
import { PaymentsService } from './payments.service';

const withReceipt = { payment: { select: { receiptPublicId: true } } } as const;
type EntryWithReceipt = Prisma.BankStatementEntryGetPayload<{ include: typeof withReceipt }>;
const invoiceSelect = {
  ...invoiceBalanceSelect, id: true, invoiceNumber: true, status: true, currencyMinorUnit: true,
  customer: { select: { name: true } },
  payments: { select: {
    id: true, amount: true, currencyCode: true, date: true, method: true, gatewayLinkId: true, receiptPublicId: true,
    bankEntry: { select: { id: true } },
  } },
} as const;
type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;
type Reason = 'recorded' | 'reference' | 'amount' | 'manual';
export interface Candidate {
  id: string; invoiceNumber: string; customerName: string; remaining: number | string;
  currencyCode: string; currencyMinorUnit: number; kind: 'payment' | 'invoice'; reason: Reason;
  paymentId: string | null; receiptNumber: string | null;
}
const rank: Record<Reason, number> = { recorded: 0, reference: 1, amount: 2, manual: 3 };

function rowView(row: EntryWithReceipt) {
  return {
    id: row.id, account: row.account, date: row.date.toISOString().slice(0, 10), reference: row.reference,
    description: row.description, amount: Number(row.amount), currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit,
    status: row.paymentId ? 'matched' : row.invoiceId ? 'reversed' : 'unmatched',
    invoiceId: row.invoiceId, invoiceNumber: row.invoiceNumber, receiptPublicId: row.payment?.receiptPublicId ?? null,
  };
}

function pageOptions(page: number, pageSize: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new BadRequestException('Nomor halaman atau batas baris tidak sah.');
  }
  return { skip: (page - 1) * pageSize, take: pageSize };
}

// Older invoices may use a different precision. Only an exact conversion can be posted.
function inInvoiceUnits(row: BankStatementEntry, invoice: Invoice) {
  const digits = invoice.currencyMinorUnit;
  if (digits < 0 || digits > 9 || invoice.currencyCode !== row.currencyCode) return null;
  const shift = digits - row.currencyMinorUnit;
  if (shift >= 0) return row.amount * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return row.amount % divisor === 0n ? row.amount / divisor : null;
}

function hasInvoiceNumber(row: BankStatementEntry, number: string) {
  // Keep INV-1 from falsely suggesting INV-10.
  const escaped = number.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('(?:^|[^\\p{L}\\p{N}])' + escaped + '(?=$|[^\\p{L}\\p{N}])', 'iu');
  return pattern.test(row.description) || pattern.test(row.reference);
}

function choices(row: BankStatementEntry, invoice: Invoice): Candidate[] {
  const amount = inInvoiceUnits(row, invoice);
  if (amount === null || invoice.status === 'draft') return [];
  const { remaining } = getInvoiceBalance(invoice);
  const common = { id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
    remaining: remaining > BigInt(Number.MAX_SAFE_INTEGER) ? remaining.toString() : Number(remaining),
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit };
  const start = row.date.getTime();
  const existing = invoice.payments.filter(p => p.currencyCode === row.currencyCode && p.amount === amount &&
    p.method === 'transfer' && !p.gatewayLinkId && !p.bankEntry && p.date.getTime() >= start && p.date.getTime() < start + 86400000);
  if (existing.length) return existing.map(p => ({ ...common, kind: 'payment', reason: 'recorded',
    paymentId: p.id, receiptNumber: receiptNumber(p.receiptPublicId) }));
  if (invoice.status === 'paid' || amount > remaining || amount > BigInt(Number.MAX_SAFE_INTEGER)) return [];
  const reason = hasInvoiceNumber(row, invoice.invoiceNumber) ? 'reference' : remaining === amount ? 'amount' : 'manual';
  return [{ ...common, kind: 'invoice', reason, paymentId: null, receiptNumber: null }];
}

@Injectable()
export class BankReconciliationService {
  constructor(private prisma: PrismaService, private payments: PaymentsService) {}

  async importCsv(businessId: string, userId: string, account: string, csv: string, mapping?: BankMapping, previewOnly = false, references?: Record<string,string>) {
    if (typeof account !== 'string' || !account.trim() || account.length > 80 || /[\u0000-\u001f]/.test(account)) {
      throw new BadRequestException('Isi nama rekening yang sama pada setiap impor (maksimal 80 karakter).');
    }
    account = account.trim();
    const accountKey = account.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
    const rows = parseBankCsv(csv, mapping, references);
    return this.prisma.$transaction(async tx => {
      const currencies = await tx.currency.findMany({ where: { code: { in: rows.map(r => r.currency) } }, select: { code: true, minorUnit: true } });
      const precision = new Map(currencies.map(c => [c.code, c.minorUnit]));
      const existing = await tx.bankStatementEntry.findMany({
        where: { businessId, accountKey, reference: { in: rows.map(r => r.reference) } },
      });
      const seen = new Map<string, Prisma.BankStatementEntryCreateManyInput>(existing.map(r => [r.reference, r]));
      const pending: Prisma.BankStatementEntryCreateManyInput[] = [];
      const preview = [];
      let duplicates = 0;
      for (const row of rows) {
        const known = seen.get(row.reference);
        const digits = known?.currencyCode === row.currency ? known.currencyMinorUnit : precision.get(row.currency);
        if (digits === undefined) throw new BadRequestException('Baris ' + row.line + ': mata uang tidak tersedia.');
        const date = new Date(row.date + 'T00:00:00Z');
        const amount = row.excluded === 'zero' ? 0n : minorAmount(row.amount, digits, row.line);
        preview.push({ line: row.line, date: row.date, reference: row.reference, description: row.description,
          referenceEditable: row.referenceEditable, amount: Number(amount),
          currencyCode: row.currency, currencyMinorUnit: digits, status: row.excluded ?? (known ? 'duplicate' : 'new') });
        if (row.excluded) continue;
        if (known) {
          if (known.amount !== amount || known.currencyCode !== row.currency || new Date(known.date).getTime() !== date.getTime() || known.description !== row.description) {
            throw new ConflictException('Baris ' + row.line + ': referensi pada rekening ini sudah memiliki rincian berbeda.');
          }
          duplicates++;
        } else {
          const record = { businessId, account, accountKey, date, reference: row.reference, description: row.description, amount, currencyCode: row.currency, currencyMinorUnit: digits };
          seen.set(row.reference, record);
          pending.push(record);
        }
      }
      if (previewOnly) return { rows: preview, ready: pending.length, duplicates, excluded: rows.length - pending.length - duplicates };
      if (pending.length) {
        await tx.bankStatementEntry.createMany({ data: pending });
        await tx.auditLog.create({ data: { businessId, userId, action: 'import', resource: 'bank-reconciliation', resourceId: businessId,
          changes: JSON.stringify({ imported: pending.length }) } });
      }
      return { imported: pending.length, duplicates, ...(mapping && { excluded: rows.length - pending.length - duplicates }) };
    });
  }

  async list(businessId: string, page: number, pageSize: number, status?: string) {
    const options = pageOptions(page, pageSize);
    if (status !== undefined && status !== 'unmatched') throw new BadRequestException('Filter status tidak sah.');
    const pending = { businessId, invoiceId: null };
    const where = status === 'unmatched' ? pending : { businessId };
    const [rows, total, unmatched] = await this.prisma.$transaction([
      this.prisma.bankStatementEntry.findMany({ where, include: withReceipt, orderBy: [{ date: 'desc' }, { id: 'desc' }], ...options }),
      this.prisma.bankStatementEntry.count({ where }),
      this.prisma.bankStatementEntry.count({ where: pending }),
    ]);
    return { data: rows.map(rowView), meta: { total, page, pageSize, unmatched } };
  }

  private async entry(tx: Prisma.TransactionClient, businessId: string, id: string) {
    const entry = await tx.bankStatementEntry.findFirst({ where: { businessId, id }, include: withReceipt });
    if (!entry) throw new NotFoundException('Mutasi tidak ditemukan.');
    return entry;
  }

  async candidates(businessId: string, id: string, q: string, page: number, pageSize: number) {
    const { skip, take } = pageOptions(page, pageSize);
    if (typeof q !== 'string' || q.length > 128) throw new BadRequestException('Kata pencarian terlalu panjang.');
    const entry = await this.entry(this.prisma, businessId, id);
    if (entry.invoiceId) return { data: [], meta: { total: 0, page, pageSize } };
    const term = q.trim();
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, customer: { businessId }, currencyCode: entry.currencyCode, AND: [
        { OR: [{ status: { in: ['sent', 'partial'] } }, { status: 'paid', payments: { some: {
          method: 'transfer', gatewayLinkId: null, bankEntry: null, currencyCode: entry.currencyCode,
          date: { gte: entry.date, lt: new Date(entry.date.getTime() + 86400000) },
        } } }] },
        ...(term ? [{ OR: [{ invoiceNumber: { contains: term } }, { customer: { name: { contains: term } } }] }] : []),
      ] }, select: invoiceSelect,
    });
    const candidates = invoices.flatMap(invoice => choices(entry, invoice)).sort((a, b) => rank[a.reason] - rank[b.reason] ||
      a.invoiceNumber.localeCompare(b.invoiceNumber) || (a.paymentId ?? '').localeCompare(b.paymentId ?? ''));
    return { data: candidates.slice(skip, skip + take), meta: { total: candidates.length, page, pageSize } };
  }

  async confirm(businessId: string, userId: string, id: string, invoiceId: string, paymentId?: string) {
    if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.length > 128 ||
        (paymentId !== undefined && (!paymentId || typeof paymentId !== 'string' || paymentId.length > 128))) {
      throw new BadRequestException('Pilih faktur atau pembayaran yang sah.');
    }
    return this.prisma.$transaction(async tx => {
      const row = await this.entry(tx, businessId, id);
      if (row.invoiceId) {
        if (row.paymentId && row.invoiceId === invoiceId && (paymentId ? paymentId === row.paymentId : row.createdPayment)) return rowView(row);
        throw new ConflictException('Mutasi ini sudah diproses. Muat ulang daftar mutasi.');
      }
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, businessId, customer: { businessId } }, select: invoiceSelect,
      });
      if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
      const choice = choices(row, invoice).find(c => c.paymentId === (paymentId ?? null));
      if (!choice) throw new ConflictException('Pilihan tidak lagi sesuai. Periksa saldo dan pembayaran transfer yang sudah tercatat.');
      // Only post new funds after rechecking eligible old transfers and the balance in this transaction.
      const matchedId = paymentId ?? (await this.payments.recordInTransaction(tx, businessId, invoiceId, {
        date: row.date.toISOString(), amount: Number(inInvoiceUnits(row, invoice)), method: 'transfer',
      }, userId)).id;
      const updated = await tx.bankStatementEntry.update({ where: { id },
        data: { invoiceId, invoiceNumber: invoice.invoiceNumber, paymentId: matchedId, createdPayment: !paymentId }, include: withReceipt });
      await tx.auditLog.create({ data: { businessId, userId, action: 'match', resource: 'bank-reconciliation',
        resourceId: id, changes: JSON.stringify({ invoiceId, paymentId: matchedId, createdPayment: !paymentId }) } });
      return rowView(updated);
    });
  }
}
