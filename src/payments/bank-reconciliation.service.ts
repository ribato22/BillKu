import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { assertPeriodOpen } from '../common/period-lock';
import { accountKey as keyFor, bankFor, bankOwner, changeConflict, changeImport, importAuditId, importHistory, importStatus,
  importWarnings, requireReview, type ConfirmImportChange, type ImportChange, type ImportStatus, type Item } from './bank-imports';
import { bankDateRange, jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { type BankMapping, minorAmount, parseBankCsv } from './bank-csv';
import { bankDates, choices, digest, type EntryWithReceipt, entryVersion, invoiceSelect, inInvoiceUnits, rank, rowView, withReceipt } from './bank-match';
import { correctBankEntry, CorrectionInput, matchAuditId } from './bank-correction';
import { checkSource, depositSources, sourceWarning } from './bank-source';
import type { CurrentUserData } from '../auth/decorators';
import { PaymentsService } from './payments.service';
import { bankHistory } from './bank-history';
import { allocate, allocationCandidates, type AllocationInput } from './bank-allocations';
import { findRecords, linkRecord, type RecordSelection } from './bank-records';
import { statementPage, type BankFilters } from './bank-filters';
import { expenseFromStatement, type BankExpenseInput, type ConfirmBankExpense } from './bank-expense';
import { linkReceipts, receiptCandidates, type ReceiptLinks } from './bank-receipts';

type MatchOptions = { saveExcess?: boolean; expectedRemaining?: number; reviewVersion?: string; nearbyVersion?: string; sourceVersion?: string };
type InvoiceMatch = MatchOptions & { invoiceId: string; paymentId?: string; expectedVersion?: string };
type BankAttempt =
  | { type: 'confirm'; input: InvoiceMatch }
  | { type: 'correction'; input: CorrectionInput }
  | { type: 'allocations'; input: AllocationInput }
  | { type: 'receipts'; input: ReceiptLinks }
  | { type: 'expense'; input: ConfirmBankExpense }
  | { type: 'record'; input: RecordSelection };

function pageOptions(page: number, pageSize: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new BadRequestException('Nomor halaman atau batas baris tidak sah.');
  }
  return { skip: (page - 1) * pageSize, take: pageSize };
}

@Injectable()
export class BankReconciliationService {
  constructor(private prisma: PrismaService, private payments: PaymentsService) {}

  async accounts(user: CurrentUserData) {
    return this.prisma.$transaction(async tx => {
      await bankOwner(tx, user);
      const rows = await tx.openingBalance.findMany({ where: { businessId: user.businessId, kind: 'bank' },
        orderBy: [{ accountKey: 'asc' }, { currencyCode: 'asc' }],
        select: { id: true, account: true, currencyCode: true, date: true } });
      return rows.map(row => ({ ...row, date: jakartaDateKey(row.date) }));
    });
  }

  imports(user: CurrentUserData, page: number, pageSize: number) {
    pageOptions(page, pageSize);
    return this.prisma.$transaction(tx => importHistory(tx, user, page, pageSize));
  }

  changeImport(user: CurrentUserData, id: string, input: ImportChange, confirm?: ConfirmImportChange) {
    return this.prisma.$transaction(tx => changeImport(tx, user, id, input, confirm), { timeout: 30000 });
  }

  importStatus(user: CurrentUserData, input: ImportStatus) {
    return this.prisma.$transaction(tx => importStatus(tx, user, input));
  }

  async importChangeStatus(user: CurrentUserData, id: string, input: ConfirmImportChange) {
    try {
      return await this.prisma.$transaction(tx => changeImport(tx, user, id, input, input, true), { timeout: 30000 });
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException || error instanceof NotFoundException) {
        return { status: 'changed' };
      }
      throw error;
    }
  }

  async importCsv(businessId: string, userId: string, account: string, csv: string, mapping?: BankMapping, previewOnly = false,
    references?: Record<string, string>, options: { accountId?: string; reviewVersion?: string; requestId?: string; acceptWarnings?: boolean } = {}) {
    if (typeof account !== 'string' || !account.trim() || account.length > 80 || /[\u0000-\u001f]/.test(account)) {
      throw new BadRequestException('Isi nama rekening yang sama pada setiap impor (maksimal 80 karakter).');
    }
    account = account.trim();
    const accountKey = keyFor(account);
    const rows = parseBankCsv(csv, mapping, references);
    const { accountId, requestId, reviewVersion, acceptWarnings } = options;
    if (requestId !== undefined && !isUUID(requestId)) throw new BadRequestException('Referensi impor tidak valid.');
    if (!previewOnly && accountId !== undefined && (!requestId || !reviewVersion)) {
      throw new BadRequestException('Tinjau mutasi dan sertakan referensi impor sebelum menyimpan.');
    }
    const auditId = !previewOnly && requestId ? importAuditId(businessId, requestId) : undefined;
    const payloadHash = digest([accountKey, accountId, csv, mapping, references, reviewVersion, acceptWarnings]);
    return this.prisma.$transaction(async tx => {
      await bankOwner(tx, { businessId, userId });
      if (auditId) {
        const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
        if (prior) {
          const saved = prior.changes && JSON.parse(prior.changes);
          if (prior.businessId !== businessId || !saved || saved.payloadHash !== payloadHash) throw changeConflict();
          return saved.result;
        }
      }
      const included = rows.filter(r => !r.excluded).map(r => ({ date: new Date(r.date), currencyCode: r.currency }));
      // Older clients identify an account by name. Resolve only an unambiguous
      // name and currency, retaining imports for previously unregistered banks.
      const codes = [...new Set(included.map(r => r.currencyCode))];
      const knownBanks = accountId === undefined && codes.length ? await tx.openingBalance.findMany({
        where: { businessId, accountKey, kind: 'bank', currencyCode: { in: codes } },
      }) : [];
      const known = codes.length === 1 ? knownBanks[0] : undefined;
      const bank = accountId !== undefined ? await bankFor(tx, businessId, accountId, included) : known;
      if (included.some(r => knownBanks.some(a => r.currencyCode === a.currencyCode && jakartaDateKey(r.date) < jakartaDateKey(a.date)))) {
        throw new BadRequestException('Tanggal mutasi mendahului saldo awal rekening.');
      }
      if (bank && bank.accountKey !== accountKey) throw new BadRequestException('Nama rekening bank tidak sesuai.');
      if (bank) account = bank.account;
      const currencies = await tx.currency.findMany({ where: { code: { in: rows.map(r => r.currency) } }, select: { code: true, minorUnit: true } });
      const precision = new Map(currencies.map(c => [c.code, c.minorUnit]));
      const existing = await tx.bankStatementEntry.findMany({
        where: { businessId, accountKey, reference: { in: rows.map(r => r.reference) } },
      });
      const seen = new Map<string, Prisma.BankStatementEntryCreateManyInput>(existing.map(r => [r.reference, r]));
      const pending: (Prisma.BankStatementEntryCreateManyInput & Item)[] = [];
      const preview = [];
      let duplicates = 0;
      for (const row of rows) {
        const known = seen.get(row.reference);
        const digits = known?.currencyCode === row.currency ? known.currencyMinorUnit : precision.get(row.currency);
        if (digits === undefined) throw new BadRequestException('Baris ' + row.line + ': mata uang tidak tersedia.');
        const date = new Date(row.date + 'T00:00:00Z');
        const amount = row.excluded === 'zero' ? 0n : minorAmount(row.amount, digits, row.line);
        preview.push({ line: row.line, date: row.date, reference: row.reference, description: row.description,
          referenceEditable: row.referenceEditable, amount: Number(amount), direction: row.direction,
          currencyCode: row.currency, currencyMinorUnit: digits, status: row.excluded ?? (known ? 'duplicate' : 'new') });
        if (row.excluded) continue;
        if (known) {
          if (known.direction !== row.direction || known.amount !== amount || known.currencyCode !== row.currency || new Date(known.date).getTime() !== date.getTime() || known.description !== row.description) {
            throw new ConflictException('Baris ' + row.line + ': referensi pada rekening ini sudah memiliki rincian berbeda.');
          }
          duplicates++;
        } else {
          const record = { businessId, account, accountKey, date, reference: row.reference, description: row.description, amount, direction: row.direction, currencyCode: row.currency, currencyMinorUnit: digits };
          seen.set(row.reference, record);
          pending.push(record);
        }
      }
      const warnings = await importWarnings(tx, businessId, accountKey, pending);
      const version = digest([businessId, accountKey, accountId, bank?.id, bank?.version, preview, warnings,
        existing.map(r => r.id).sort()]);
      const excluded = rows.length - pending.length - duplicates;
      if (previewOnly) return { rows: preview, ready: pending.length, duplicates, excluded, warnings, reviewVersion: version };
      if (reviewVersion !== undefined || warnings.length) requireReview(options, version, warnings);
      const result = { imported: pending.length, duplicates, ...(mapping && { excluded }) };
      let batchId;
      if (pending.length) {
        await assertPeriodOpen(tx, businessId, ...pending.map(r => r.date));
        const batch = await tx.bankImport.create({ data: { businessId, account, accountId: bank?.id, createdAt: new Date() } });
        batchId = batch.id;
        await tx.bankStatementEntry.createMany({ data: pending.map(r => ({ ...r, importId: batch.id })) });
      }
      if (auditId || pending.length) {
        await tx.auditLog.create({ data: { id: auditId, businessId, userId, action: 'import', resource: 'bank-import',
          resourceId: batchId ?? businessId, changes: JSON.stringify({ payloadHash, reviewVersion: version, result, account, warnings }) } });
      }
      return result;
    }, { timeout: 30000 });
  }

  async list(businessId: string, page: number, pageSize: number, status?: string, filters: BankFilters = {}) {
    const options = pageOptions(page, pageSize);
    if (status !== undefined && status !== 'unmatched') throw new BadRequestException('Filter status tidak sah.');
    const { data, total, unmatched } = await this.prisma.$transaction(tx =>
      statementPage(tx, businessId, filters, status === 'unmatched', options));
    return { data, meta: { total, page, pageSize, unmatched } };
  }

  private async entry(tx: Prisma.TransactionClient, businessId: string, id: string) {
    const entry = await tx.bankStatementEntry.findFirst({ where: { businessId, id }, include: withReceipt });
    if (!entry) throw new NotFoundException('Mutasi tidak ditemukan.');
    return entry;
  }

  // The exact body and entry revision are the recovery key. The normal
  // validators run up to (but never including) their first mutation.
  async status(user: CurrentUserData, id: string, { type, input }: BankAttempt) {
    const { businessId, userId } = user;
    const expected = input.expectedVersion;
    if (!expected || !/^\d{1,10}\.[a-f0-9]{64}$/.test(expected)) throw new BadRequestException('Periksa versi mutasi.');
    return this.prisma.$transaction(async tx => {
      await bankOwner(tx, user);
      const row = await tx.bankStatementEntry.findFirst({ where: { businessId, id }, include: withReceipt });
      if (!row) return { status: 'deleted' };
      const current = entryVersion(row) === expected;
      if (!current && Number(expected.split('.')[0]) + 1 !== row.matchVersion) return { status: 'changed' };
      try {
        switch (type) {
          case 'confirm': await this.matchInvoice(tx, row, userId, input, 'check'); break;
          case 'correction': await correctBankEntry(tx, this.payments, row, user, input, 'check'); break;
          case 'allocations': await allocate(tx, this.payments, row, user, input, 'check'); break;
          case 'receipts': await linkReceipts(tx, row, user, input, 'check'); break;
          case 'expense': await expenseFromStatement(tx, userId, row, input, input, 'check'); break;
          case 'record': await linkRecord(tx, row, userId, input, 'check'); break;
        }
        return { status: current ? 'missing' : 'saved' };
      } catch (error) {
        if (error instanceof ConflictException || error instanceof BadRequestException || error instanceof NotFoundException) {
          return { status: 'changed' };
        }
        throw error;
      }
    }, { timeout: 30000 });
  }

  async history(businessId: string, id: string, page: number, pageSize: number) {
    const { skip, take } = pageOptions(page, pageSize);
    const { data, total } = await this.prisma.$transaction(tx => bankHistory(tx, businessId, id, skip, take));
    return { data, meta: { total, page, pageSize } };
  }

  async records(businessId: string, id: string, query: string, page: number, pageSize: number) {
    const { skip, take } = pageOptions(page, pageSize);
    if (typeof query !== 'string' || query.length > 128) throw new BadRequestException('Kata pencarian terlalu panjang.');
    return this.prisma.$transaction(async tx => {
      const entry = await this.entry(tx, businessId, id);
      const records = await findRecords(tx, entry);
      const dates = await bankDates(tx, entry);
      const matches = records.filter(r => r.label.toLowerCase().includes(query.trim().toLowerCase()));
      const data = matches.slice(skip, skip + take).map(r => dates.beforeOpening(r.date) ? { ...r, beforeOpening: true } : r);
      return { data, meta: { total: matches.length, page, pageSize } };
    });
  }

  async expense(user: CurrentUserData, id: string, input: BankExpenseInput, confirm?: ConfirmBankExpense) {
    return this.prisma.$transaction(async tx => {
      await bankOwner(tx, user);
      return expenseFromStatement(tx, user.userId, await this.entry(tx, user.businessId, id), input, confirm);
    });
  }

  async record(user: CurrentUserData, id: string, input: RecordSelection) {
    try {
      return await this.prisma.$transaction(async tx => {
        await bankOwner(tx, user);
        return linkRecord(tx, await this.entry(tx, user.businessId, id), user.userId, input);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2025'].includes(error.code)) {
        throw new ConflictException('Mutasi atau pencocokan berubah. Periksa kembali transaksi.');
      }
      throw error;
    }
  }

  async candidates(businessId: string, id: string, q: string, page: number, pageSize: number, correction?: string, includeExcess = false) {
    const { skip, take } = pageOptions(page, pageSize);
    if (typeof q !== 'string' || q.length > 128) throw new BadRequestException('Kata pencarian terlalu panjang.');
    const entry = await this.entry(this.prisma, businessId, id);
    if (correction !== undefined && correction !== 'move' && correction !== 'relink') throw new BadRequestException('Jenis koreksi tidak sah.');
    if (entry.direction !== 'incoming' || entry.recordId || entry.allocations.length || (correction ? !entry.invoiceId : !!entry.invoiceId) ||
        (correction === 'relink' && (entry.createdPayment || !entry.paymentId))) {
      return { data: [], meta: { total: 0, page, pageSize } };
    }
    const term = q.trim();
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, ...(entry.invoiceId && { id: { not: entry.invoiceId } }), customer: { businessId }, currencyCode: entry.currencyCode, AND: [
        { OR: [{ status: { in: ['sent', 'partial'] } }, { status: 'paid', payments: { some: {
          method: 'transfer', gatewayLinkId: null, bankEntry: null, bankAllocation: null, currencyCode: entry.currencyCode,
          date: bankDateRange(entry.date),
        } } }] },
        ...(term ? [{ OR: [{ invoiceNumber: { contains: term } }, { customer: { name: { contains: term } } }] }] : []),
      ] }, select: invoiceSelect,
    });
    const candidates = invoices.flatMap(invoice => choices(entry, invoice, includeExcess && correction !== 'relink')).filter(c => correction !== 'relink' || c.kind === 'payment')
      .sort((a, b) => Number(!!a.excess) - Number(!!b.excess) || rank[a.reason] - rank[b.reason] ||
      (a.dayDistance ?? 0) - (b.dayDistance ?? 0) ||
      a.invoiceNumber.localeCompare(b.invoiceNumber) || (a.paymentId ?? '').localeCompare(b.paymentId ?? ''));
    const dates = await bankDates(this.prisma, entry);
    const visible = candidates.slice(skip, skip + take);
    const sources = !correction && visible.some(c => c.kind === 'invoice') ? await depositSources(this.prisma, entry) : undefined;
    const data = visible.map(c => {
      const warning = c.kind === 'invoice' && sourceWarning(sources, c);
      return { ...c, ...(dates.beforeOpening(c.paymentDate) && { beforeOpening: true }), ...(warning && { sourceWarning: warning }) };
    });
    return { data, meta: { total: candidates.length, page, pageSize } };
  }

  async confirm(businessId: string, userId: string, id: string, invoiceId: string, paymentId?: string, expectedVersion?: string,
    terms: MatchOptions = {}) {
    return this.prisma.$transaction(async tx => this.matchInvoice(tx, await this.entry(tx, businessId, id), userId,
      { ...terms, invoiceId, paymentId, expectedVersion }, 'save'));
  }

  private async matchInvoice(tx: Prisma.TransactionClient, row: EntryWithReceipt, userId: string,
    input: InvoiceMatch, mode: 'save' | 'check') {
    const { businessId, id } = row;
    const { invoiceId, paymentId, expectedVersion, saveExcess, expectedRemaining, reviewVersion, nearbyVersion, sourceVersion } = input;
    if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.length > 128 ||
        (paymentId !== undefined && (!paymentId || typeof paymentId !== 'string' || paymentId.length > 128))) {
      throw new BadRequestException('Pilih faktur atau pembayaran yang sah.');
    }
    if (sourceVersion !== undefined && (paymentId !== undefined || !expectedVersion ||
        typeof sourceVersion !== 'string' || !/^[a-f0-9]{64}$/.test(sourceVersion))) {
      throw new BadRequestException('Periksa sumber mutasi sebelum mencatat pembayaran baru.');
    }
    if (nearbyVersion !== undefined && (paymentId !== undefined || !expectedVersion ||
        typeof nearbyVersion !== 'string' || !/^[a-f0-9]{64}$/.test(nearbyVersion))) {
      throw new BadRequestException('Periksa transfer pada tanggal berdekatan sebelum mencatat pembayaran baru.');
    }
    if (saveExcess === true ? (paymentId !== undefined || !expectedVersion || !Number.isSafeInteger(expectedRemaining) ||
        expectedRemaining! < 1 || typeof reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(reviewVersion))
      : (saveExcess !== undefined && saveExcess !== false) || expectedRemaining !== undefined || reviewVersion !== undefined) {
      throw new BadRequestException('Periksa sisa faktur dan konfirmasi kelebihan sebagai saldo pelanggan.');
    }
    if (row.direction !== 'incoming' || row.recordId || row.allocations.length) throw new ConflictException('Mutasi ini tidak bisa membayar faktur.');
    if (row.invoiceId) {
      if (row.paymentId && row.invoiceId === invoiceId && (paymentId ? paymentId === row.paymentId : row.createdPayment)) {
        if (mode === 'check' || saveExcess || nearbyVersion || sourceVersion) {
          const audit = await tx.auditLog.findFirst({ where: { id: matchAuditId(id, row.matchVersion), businessId, userId,
            resource: 'bank-reconciliation', resourceId: id, action: 'match' },
            select: { changes: true } });
          const saved = audit?.changes && JSON.parse(audit.changes);
          if (!saved || saved.invoiceId !== invoiceId || saved.paymentId !== row.paymentId || saved.createdPayment !== !paymentId ||
              saved.reviewVersion !== reviewVersion || saved.nearbyVersion !== nearbyVersion || saved.sourceVersion !== sourceVersion ||
              saved.expectedVersion !== expectedVersion || saved.expectedRemaining !== expectedRemaining) {
            throw new ConflictException('Rincian pembayaran atau saldo pelanggan berubah.');
          }
        }
        return rowView(row);
      }
      throw new ConflictException('Mutasi ini sudah diproses. Muat ulang daftar mutasi.');
    }
    // Old clients can confirm a fresh import. A reopened entry requires the current version to stop delayed requests.
    if ((expectedVersion !== undefined || row.matchVersion > 0) && expectedVersion !== entryVersion(row)) {
      throw new ConflictException('Versi mutasi berubah. Muat ulang sebelum mencocokkan.');
    }
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } }, select: invoiceSelect,
    });
    if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
    const choice = choices(row, invoice, saveExcess).find(c => c.paymentId === (paymentId ?? null));
    if (!choice || choice.nearbyVersion !== nearbyVersion ||
        (saveExcess && (!choice.excess || choice.reviewVersion !== reviewVersion || choice.remaining !== expectedRemaining))) {
      throw new ConflictException('Pilihan tidak lagi sesuai. Periksa saldo dan pembayaran transfer yang sudah tercatat.');
    }
    (await bankDates(tx, row)).requireValid(choice.paymentDate);
    if (!paymentId) checkSource(sourceWarning(await depositSources(tx, row), choice), sourceVersion);
    if (mode === 'check') {
      if (!paymentId) await assertPeriodOpen(tx, businessId, row.date);
      return rowView(row);
    }
    // Only post new funds after rechecking eligible old transfers and the balance in this transaction.
    const matchedId = paymentId ?? (await this.payments.recordInTransaction(tx, businessId, invoiceId, {
      date: row.date.toISOString(), amount: Number(inInvoiceUnits(row, invoice)), method: 'transfer',
      ...(saveExcess && { saveExcess, expectedRemaining }),
    }, userId)).id;
    const updated = await tx.bankStatementEntry.update({ where: { id },
      data: { invoiceId, invoiceNumber: invoice.invoiceNumber, paymentId: matchedId, createdPayment: !paymentId,
        matchVersion: { increment: 1 } }, include: withReceipt });
    await tx.auditLog.create({ data: { id: matchAuditId(id, updated.matchVersion), businessId, userId, action: 'match', resource: 'bank-reconciliation',
      resourceId: id, changes: JSON.stringify({ invoiceId, invoiceNumber: invoice.invoiceNumber, paymentId: matchedId, createdPayment: !paymentId,
        expectedVersion, nearbyVersion, sourceVersion,
        ...(saveExcess && { reviewVersion, expectedRemaining, excess: choice.excess, currencyMinorUnit: invoice.currencyMinorUnit }) }) } });
    return rowView(updated);
  }

  async correct(user: CurrentUserData, id: string, input: CorrectionInput, commit: boolean) {
    return this.prisma.$transaction(async tx => correctBankEntry(tx, this.payments, await this.entry(tx, user.businessId, id), user, input, commit));
  }

  async receiptCandidates(user: CurrentUserData, id: string, query: string, page: number, pageSize: number) {
    const { skip, take } = pageOptions(page, pageSize);
    return this.prisma.$transaction(async tx => {
      const options = await receiptCandidates(tx, await this.entry(tx, user.businessId, id), user, query);
      return { data: options.slice(skip, skip + take), meta: { total: options.length, page, pageSize } };
    });
  }

  async linkReceipts(user: CurrentUserData, id: string, input: ReceiptLinks, commit: boolean) {
    return this.prisma.$transaction(async tx =>
      linkReceipts(tx, await this.entry(tx, user.businessId, id), user, input, commit));
  }

  async allocationCandidates(businessId: string, id: string, query: string, page: number, pageSize: number) {
    const { skip, take } = pageOptions(page, pageSize);
    return this.prisma.$transaction(async tx => {
      const row = await this.entry(tx, businessId, id);
      const choices = await allocationCandidates(tx, row, query);
      const currentIds = new Set(row.allocations.map(a => a.invoiceId));
      const current = choices.filter(c => currentIds.has(c.invoiceId));
      const term = query.trim().toLowerCase();
      const matches = term ? choices.filter(c => c.invoiceNumber.toLowerCase().includes(term) || c.customerName.toLowerCase().includes(term)) : choices;
      return { data: matches.slice(skip, skip + take), meta: { total: matches.length, page, pageSize, current } };
    });
  }

  async allocate(user: CurrentUserData, id: string, input: AllocationInput, commit: boolean) {
    return this.prisma.$transaction(async tx =>
      allocate(tx, this.payments, await this.entry(tx, user.businessId, id), user, input, commit), { timeout: 30000 });
  }
}
