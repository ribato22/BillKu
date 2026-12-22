import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { accountBooks } from '../reports/cash-book';
import { catalogCurrency, currencyScale, reportCurrency } from '../reports/report-currency';
import { cashAvailable } from '../pos/drawer-balance';
import { assertPeriodOpen } from '../common/period-lock';
import { getInvoiceBalance, invoiceBalanceSelect, statusAfterSettlementChange } from '../invoices/invoice-balance';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { PrismaService } from '../prisma/prisma.service';
import { assertCashAccount } from './cash-account';
import { checkCashOutflow } from './cash-outflow';
import { balanceProofNumber } from './customer-balance-proof';
import { documentAmount, receiptAccessSelect, receiptNumber, visibleReceiptId } from './payment-receipt';
import { PaymentsService } from './payments.service';

export type BalanceInput = {
  requestId: string; kind: 'apply' | 'refund'; amount: number; date: string; reason: string;
  cashAccountId?: string;
  method?: 'transfer' | 'cash'; targetInvoiceId?: string; confirmed?: boolean; reviewVersion?: string;
};

export type ChangeInput = Pick<BalanceInput, 'requestId' | 'reason' | 'method' | 'targetInvoiceId' | 'confirmed' | 'reviewVersion'> & {
  action: 'cancel' | 'correct'; amount?: number; cashAccountId?: string;
};

const historySelect = {
  requestId: true, cashAccountId: true,
  id: true, businessId: true, currencyCode: true, kind: true, amount: true, date: true, method: true, actorName: true, reason: true,
  targetPayment: { select: { ...receiptAccessSelect, id: true, invoiceId: true, invoice: { select: { invoiceNumber: true } } } },
} as const;
const invoiceSelect = {
  ...invoiceBalanceSelect, id: true, status: true, currencyMinorUnit: true, issueDate: true, invoiceNumber: true,
  customer: { select: { name: true } }, business: { select: { closedThrough: true } },
  payments: { select: { ...invoiceBalanceSelect.payments.select, date: true, id: true } },
  creditNotes: { ...invoiceBalanceSelect.creditNotes, select: { ...invoiceBalanceSelect.creditNotes.select, appliedAt: true, issueDate: true } },
  balanceUses: { select: historySelect, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  _count: { select: { paymentLinks: pendingCount } },
} as const satisfies Prisma.InvoiceSelect;

type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;
type History = Prisma.CustomerBalanceUseGetPayload<{ select: typeof historySelect }>;
const hash = (items: unknown) => createHash('sha256').update(JSON.stringify(items)).digest('hex');

function proof(use: History) {
  const payment = use.targetPayment;
  return {
    id: use.id, proofNumber: balanceProofNumber(use.id), kind: use.kind, method: use.method, date: jakartaDateKey(use.date),
    ...(use.cashAccountId && { cashAccountId: use.cashAccountId }),
    amount: Number(use.amount), actorName: use.actorName, reason: use.reason,
    targetInvoiceId: payment?.invoiceId ?? null, targetInvoiceNumber: payment?.invoice.invoiceNumber ?? null,
    receiptPublicId: visibleReceiptId(payment),
    receiptNumber: payment ? receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber) : null,
  };
}

// Never spend an excess before the receipts/credits supporting it, or before a previous use.
function earliestDate(invoice: Invoice) {
  let day = jakartaDateKey(invoice.issueDate);
  const closed = invoice.business.closedThrough;
  if (closed && day.slice(0, 7) <= closed) {
    const [year, month] = closed.split('-').map(Number);
    day = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  }
  function include(date: Date) {
    const key = jakartaDateKey(date);
    if (key > day) day = key;
  }
  for (const p of invoice.payments) if (p.currencyCode === invoice.currencyCode) include(p.date);
  for (const note of invoice.creditNotes) {
    if (note.customerId === invoice.customerId && note.businessId === invoice.businessId &&
        note.currencyCode === invoice.currencyCode && note.appliedAmount > 0n) include(note.appliedAt ?? note.issueDate);
  }
  for (const use of invoice.balanceUses) include(use.date);
  return day;
}

function convert(amount: bigint, from: number, to: number) {
  if (from < 0 || from > 9 || to < 0 || to > 9) throw new BadRequestException('Periksa presisi mata uang faktur.');
  const scaled = amount * 10n ** BigInt(to);
  const denominator = 10n ** BigInt(from);
  if (scaled % denominator || scaled / denominator > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Nominal tidak dapat dipakai pada faktur tujuan tanpa pembulatan.');
  }
  return scaled / denominator;
}

function validate(input: BalanceInput, commit: boolean) {
  const date = new Date(input.date + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || jakartaDateKey(date) !== input.date || input.date > jakartaDateKey(new Date())) {
    throw new BadRequestException('Pilih tanggal transaksi WIB yang sah hingga hari ini.');
  }
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || !input.reason?.trim()) {
    throw new BadRequestException('Isi nominal positif dan alasan transaksi.');
  }
  if (input.kind === 'refund') {
    if (!input.method || input.targetInvoiceId !== undefined || (commit && input.confirmed !== true)) {
      throw new BadRequestException('Pilih metode dan konfirmasi bahwa dana sudah dikembalikan.');
    }
  } else if (input.kind !== 'apply' || !input.targetInvoiceId || input.method !== undefined || input.cashAccountId !== undefined) {
    throw new BadRequestException('Pilih faktur tujuan untuk memakai saldo.');
  }
  if (commit && !input.reviewVersion) throw new BadRequestException('Periksa pratinjau sebelum menyimpan.');
  return date;
}

function scope(user: CurrentUserData) {
  return { businessId: user.businessId, business: { userId: user.userId }, customer: { businessId: user.businessId } };
}

// The caller has already checked ownership. Physical cash uses the latest
// count whereas a bank account uses the same attributed postings as Buku Kas.
async function refundImpacts(tx: Prisma.TransactionClient, original: History, digits: number,
  nextId: string | null, amount: bigint, method: ChangeInput['method']) {
  const { businessId, currencyCode, date, cashAccountId: priorId } = original;
  const ids = [...new Set([priorId, nextId].filter((id): id is string => !!id))];
  const impacts = [];
  let books: Awaited<ReturnType<typeof accountBooks>> | undefined;
  for (const id of ids) {
    const account = await assertCashAccount(tx, businessId, currencyCode, date, id);
    if (!account) throw new BadRequestException('Pilih rekening yang berlaku.');
    if (id === nextId && (priorId !== nextId || original.method !== method) &&
        account.kind !== (method === 'cash' ? 'cash' : 'bank')) {
      throw new BadRequestException('Sesuaikan rekening sumber dengan metode pengembalian dana.');
    }
    const change = (id === priorId ? original.amount : 0n) - (id === nextId ? amount : 0n);
    let counted = false;
    let balance: bigint, precision: number;
    if (account.kind === 'cash') {
      precision = (await catalogCurrency(tx, businessId, currencyCode)).currencyMinorUnit;
      const available = await cashAvailable(tx, businessId, { code: currencyCode, minorUnit: precision }, id);
      balance = available.balance;
      // Earlier posting days affect the book, never a later physical count.
      counted = !!available.closedAt && jakartaDay(date) < jakartaDay(available.closedAt);
    } else {
      books ??= await accountBooks(tx, businessId, await reportCurrency(tx, businessId, currencyCode),
        jakartaDateRange(jakartaDay(new Date())).lt);
      const row = books.accounts.find(a => a.id === id);
      if (!row) throw new ConflictException('Periksa rekening pengembalian dana.');
      balance = BigInt(row.book.balance);
      precision = books.currencyMinorUnit;
    }
    const currencyMinorUnit = Math.max(precision, digits);
    const before = balance * currencyScale(precision, currencyMinorUnit);
    impacts.push({ id, account: account.account, kind: account.kind, currencyMinorUnit, before: documentAmount(before),
      after: documentAmount(counted ? before : before + change * currencyScale(digits, currencyMinorUnit)),
      ...(counted && { alreadyCounted: true }) });
  }
  return impacts;
}

@Injectable()
export class CustomerBalanceService {
  constructor(private db: PrismaService, private payments: PaymentsService) {}

  findRequest(user: CurrentUserData, key: string, expected: {
    sourceInvoiceId?: string; useId?: string; targetInvoiceId?: string;
  }) {
    const requestId = key.toLowerCase();
    const owned = { businessId: user.businessId, sourceInvoice: scope(user) };
    const mismatch = () => new ConflictException('Referensi saldo sudah digunakan untuk transaksi berbeda.');
    return this.db.$transaction(async tx => {
      // Changes archive the original key. A corrected use has a separate, server-generated
      // key, so follow its replacement ID and never replay an archived receipt URL.
      const reversal = await tx.customerBalanceReversal.findFirst({
        where: { ...owned, OR: [{ requestId }, { originalRequestId: requestId }] },
        select: { id: true, sourceInvoiceId: true, requestId: true, replacementId: true },
      });
      const findUse = (where: Prisma.CustomerBalanceUseWhereInput) => tx.customerBalanceUse.findFirst({
        where: {
          ...owned, ...where,
          OR: [{ targetPaymentId: null }, { targetPayment: { invoice: scope(user) } }],
        },
        select: { ...historySelect, sourceInvoiceId: true },
      });
      if (!reversal) {
        const use = await findUse({ requestId });
        if (!use) return { status: 'missing' };
        if (expected.useId !== undefined ||
            (expected.sourceInvoiceId !== undefined && expected.sourceInvoiceId !== use.sourceInvoiceId) ||
            (expected.targetInvoiceId !== undefined && expected.targetInvoiceId !== use.targetPayment?.invoiceId)) throw mismatch();
        return { status: 'saved', sourceInvoiceId: use.sourceInvoiceId, useId: use.id, result: proof(use) };
      }

      const { sourceInvoiceId, id: useId, replacementId } = reversal;
      if ((expected.sourceInvoiceId !== undefined && expected.sourceInvoiceId !== sourceInvoiceId) ||
          (expected.useId !== undefined && expected.useId !== useId)) throw mismatch();
      const archived = { status: 'deleted', sourceInvoiceId, useId };
      if (reversal.requestId !== requestId) return archived;
      const replacement = replacementId ? await findUse({ id: replacementId, sourceInvoiceId }) : null;
      if (replacementId && !replacement) return archived;
      if (expected.targetInvoiceId !== undefined && expected.targetInvoiceId !== replacement?.targetPayment?.invoiceId) throw mismatch();
      return { status: 'saved', sourceInvoiceId, useId, result: {
        action: replacement ? 'correct' : 'cancel', originalProofNumber: balanceProofNumber(useId),
        replacement: replacement ? proof(replacement) : null,
      } };
    });
  }

  async list(user: CurrentUserData) {
    const invoices = await this.db.invoice.findMany({
      where: { ...scope(user), status: { not: 'draft' } },
      select: { ...invoiceSelect, balanceReversals: { where: { businessId: user.businessId }, orderBy: { createdAt: 'desc' } } },
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
    });
    const targets = new Map<string, { invoiceId: string; invoiceNumber: string; remaining: number | string;
      currencyMinorUnit: number; issueDate: string }[]>();
    const key = (row: Invoice) => row.customerId + ':' + row.currencyCode;
    const balances = invoices.map(row => ({ row, ...getInvoiceBalance(row) }));
    for (const { row, remaining } of balances) {
      if (!remaining || row.status === 'paid' || row._count.paymentLinks) continue;
      const items = targets.get(key(row)) ?? [];
      items.push({ invoiceId: row.id, invoiceNumber: row.invoiceNumber, remaining: documentAmount(remaining),
        currencyMinorUnit: row.currencyMinorUnit, issueDate: jakartaDateKey(row.issueDate) });
      targets.set(key(row), items);
    }
    return balances.flatMap(({ row, overpaid, remaining }) => {
      const history = row.balanceUses.filter(use => use.businessId === row.businessId && use.currencyCode === row.currencyCode);
      if (!overpaid && !history.length && !row.balanceReversals.length) return [];
      const archived = row.balanceReversals.map(entry => ({
        ...JSON.parse(entry.originalProof) as ReturnType<typeof proof>,
        reversal: { action: entry.replacementId ? 'correct' : 'cancel', reason: entry.reason, actorName: entry.actorName,
          createdAt: entry.createdAt, replacementProofNumber: entry.replacementId ? balanceProofNumber(entry.replacementId) : null },
      }));
      return [{ invoiceId: row.id, invoiceNumber: row.invoiceNumber, customerId: row.customerId, customerName: row.customer.name,
        currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit, available: documentAmount(overpaid),
        ...(remaining > 0n && { sourceRemaining: documentAmount(remaining) }),
        pendingPosting: row._count.paymentLinks > 0, earliestDate: earliestDate(row),
        targets: overpaid || history.some(h => h.kind === 'apply')
          ? (targets.get(key(row)) ?? []).filter(target => target.invoiceId !== row.id) : [],
        history: [...history.map(proof), ...archived] }];
    });
  }

  async change(user: CurrentUserData, sourceInvoiceId: string, useId: string, input: ChangeInput, commit: boolean) {
    const { businessId, userId } = user;
    const { action, targetInvoiceId, method, reason } = input;
    const requestId = input.requestId.toLowerCase();
    const cancelling = action === 'cancel';
    if (!reason?.trim() || (commit && (!input.reviewVersion || input.confirmed !== true))) {
      throw new BadRequestException('Isi alasan, periksa pratinjau dan konfirmasi perubahan saldo.');
    }
    if (cancelling ? [input.amount, method, targetInvoiceId, input.cashAccountId].some(x => x !== undefined)
      : !Number.isSafeInteger(input.amount) || input.amount! <= 0) {
      throw new BadRequestException('Periksa data perubahan saldo.');
    }
    const selection = [businessId, userId, sourceInvoiceId, useId, action, input.amount, targetInvoiceId, method, reason];
    if (input.cashAccountId !== undefined) selection.push(input.cashAccountId);
    const payloadHash = hash([selection, input.reviewVersion]);
    return this.db.$transaction(async tx => {
      const originalProofNumber = balanceProofNumber(useId);
      const conflict = () => new ConflictException('Transaksi saldo berubah. Muat ulang riwayat dan periksa kembali.');
      const previous = await tx.customerBalanceReversal.findFirst({
        where: { businessId, OR: [{ requestId }, { originalRequestId: requestId }, { id: useId }] },
      });
      if (previous) {
        if (!commit || previous.requestId !== requestId || previous.payloadHash !== payloadHash) throw conflict();
        const replacement = previous.replacementId ? await tx.customerBalanceUse.findFirst({
          where: { id: previous.replacementId, businessId, sourceInvoiceId }, select: historySelect,
        }) : null;
        if (previous.replacementId && !replacement) throw conflict();
        return { action, originalProofNumber, replacement: replacement ? proof(replacement) : null };
      }
      if (await tx.customerBalanceUse.findUnique({ where: { businessId_requestId: { businessId, requestId } } })) throw conflict();
      const source = await tx.invoice.findFirst({
        where: { ...scope(user), id: sourceInvoiceId, status: { not: 'draft' } }, select: invoiceSelect,
      });
      const original = source?.balanceUses.find(use => use.id === useId && use.businessId === businessId && use.currencyCode === source.currencyCode);
      if (!source || !original) throw new NotFoundException('Riwayat saldo pelanggan tidak ditemukan.');
      const applying = original.kind === 'apply';
      if (!cancelling && (applying ? !targetInvoiceId || method !== undefined || input.cashAccountId !== undefined
        : !method || targetInvoiceId !== undefined)) {
        throw new BadRequestException('Periksa tujuan pemakaian atau metode pengembalian.');
      }
      const amount = BigInt(input.amount ?? 0);
      const date = original.date;
      const oldId = original.targetPayment?.invoiceId;
      const refundAccountId = cancelling || applying ? null : input.cashAccountId ?? original.cashAccountId;
      if (!cancelling && original.amount === amount && (applying ? targetInvoiceId === oldId :
        method === original.method && refundAccountId === original.cashAccountId)) {
        throw new BadRequestException('Tidak ada perubahan pada transaksi saldo.');
      }
      requireNoPendingPayment(source._count.paymentLinks);
      await assertPeriodOpen(tx, businessId, date);
      if (await tx.bankStatementEntry.findFirst({ where: { businessId, recordKind: 'customerRefund', recordId: useId } })) {
        throw new ConflictException('Lepaskan pencocokan mutasi bank sebelum mengubah pengembalian saldo.');
      }
      // A later credit-note reversal can reopen the source. Removing a use
      // settles its outstanding amount before freeing any customer credit.
      const sourceBefore = getInvoiceBalance(source);
      const otherUses = source.balanceUses.filter(use => use.id !== useId);
      const restoredCredit = getInvoiceBalance({ ...source, balanceUses: otherUses }).overpaid;
      if (amount > restoredCredit) throw new ConflictException('Nominal melebihi saldo yang dapat digunakan.');
      const updatedSource = { ...source, balanceUses: cancelling ? otherUses : [...otherUses, { ...original, amount }] };
      const sourceAfter = getInvoiceBalance(updatedSource);
      // An increase must have been funded on the original day, independently of later uses.
      if (amount > original.amount && earliestDate({ ...source, balanceUses: [] }) > jakartaDateKey(date)) {
        throw new ConflictException('Periksa tanggal penerimaan saldo sebelum menambah nominal.');
      }
      const findTarget = (id: string) => tx.invoice.findFirst({
        where: { ...scope(user), id, customerId: source.customerId, currencyCode: source.currencyCode, status: { not: 'draft' } },
        select: invoiceSelect,
      });
      const old = oldId ? await findTarget(oldId) : null;
      const oldPayment = old?.payments.find(p => p.id === original.targetPayment?.id);
      if (applying && (!old || !oldPayment || oldPayment.amount !== convert(original.amount, source.currencyMinorUnit, old.currencyMinorUnit)
        || oldPayment.currencyCode !== source.currencyCode || oldPayment.date.getTime() !== date.getTime())) throw conflict();
      const oldBalance = old ? getInvoiceBalance(old) : null;
      const oldBefore = oldBalance?.remaining ?? null;
      const restored = old && oldPayment
        ? getInvoiceBalance({ ...old, payments: old.payments.filter(p => p.id !== oldPayment.id) }) : null;
      if (old && restored) {
        requireNoPendingPayment(old._count.paymentLinks);
        const refunds = await tx.salesReturn.aggregate({ where: { businessId, invoiceId: old.id, reversedAt: null }, _sum: { refundAmount: true } });
        if (old.balanceUses.length || (refunds._sum.refundAmount ?? 0n) > restored.totalPaid) {
          throw new ConflictException('Periksa penggunaan saldo atau pengembalian dana pada faktur tujuan terlebih dahulu.');
        }
      }
      const same = !!oldId && targetInvoiceId === oldId;
      const target = same ? old : targetInvoiceId && targetInvoiceId !== sourceInvoiceId ? await findTarget(targetInvoiceId) : null;
      if (!cancelling && applying && (!target || (!same && target.status === 'paid'))) {
        throw new NotFoundException('Faktur tujuan pelanggan tidak tersedia.');
      }
      if (target) {
        requireNoPendingPayment(target._count.paymentLinks);
        if (jakartaDateKey(date) < jakartaDateKey(target.issueDate)) throw new BadRequestException('Tanggal transaksi mendahului faktur tujuan.');
      }
      const targetAmount = target ? convert(amount, source.currencyMinorUnit, target.currencyMinorUnit) : 0n;
      const before = target ? getInvoiceBalance(target).remaining : 0n;
      const capacity = same ? restored!.remaining : before;
      if (targetAmount > capacity) throw new ConflictException('Nominal melebihi sisa faktur tujuan.');
      const accountImpacts = applying ? [] : await refundImpacts(tx, original, source.currencyMinorUnit, refundAccountId, amount, method);
      const preview = {
        ...(accountImpacts.length && { accountImpacts }),
        availableBefore: documentAmount(sourceBefore.overpaid), availableAfter: documentAmount(sourceAfter.overpaid),
        ...(sourceBefore.remaining !== sourceAfter.remaining && {
          sourceRemainingBefore: documentAmount(sourceBefore.remaining), sourceRemainingAfter: documentAmount(sourceAfter.remaining),
        }),
        oldTargetBefore: oldBefore === null ? null : documentAmount(oldBefore),
        oldTargetAfter: restored ? documentAmount(same ? capacity - targetAmount : restored.remaining) : null,
        ...(oldBalance?.overpaid && restored ? { oldTargetCreditBefore: documentAmount(oldBalance.overpaid),
          oldTargetCreditAfter: documentAmount(restored.overpaid) } : {}),
        oldTargetInvoiceNumber: old?.invoiceNumber ?? null, oldTargetMinorUnit: old?.currencyMinorUnit ?? null,
        targetBefore: target ? documentAmount(before) : null, targetAfter: target ? documentAmount(capacity - targetAmount) : null,
        targetInvoiceNumber: target?.invoiceNumber ?? null, targetMinorUnit: target?.currencyMinorUnit ?? null,
      };
      const reviewVersion = hash([selection, preview, source.customerId, source.customer.name, source.invoiceNumber,
        source.currencyCode, source.currencyMinorUnit, source.balanceUses.map(u => u.id), original.requestId,
        ...(original.cashAccountId ? [original.cashAccountId] : []),
        ...[source, old, target].map(invoice => invoice?.payments.map(p => p.id).sort())]);
      if (!commit) return { ...preview, reviewVersion,
        ...(refundAccountId && { cashAccountId: refundAccountId }) };
      if (reviewVersion !== input.reviewVersion) throw conflict();
      if (refundAccountId) {
        const debit = amount - (refundAccountId === original.cashAccountId ? original.amount : 0n);
        await checkCashOutflow(tx, businessId, refundAccountId, debit, source.currencyMinorUnit);
      }

      // Only active uses participate in reports. Archive the original proof without
      // its bearer URL, and withdraw its payment and receipt in the same transaction.
      await tx.customerBalanceUse.delete({ where: { id: useId, businessId, sourceInvoiceId } });
      if (old && oldPayment) {
        await this.payments.cancelInTransaction(tx, businessId, old.id, oldPayment.id, user, { reason });
      }
      const payment = target ? await this.payments.recordInTransaction(tx, businessId, target.id, {
        method: 'other', amount: Number(targetAmount), date: date.toISOString(), note: 'Saldo pelanggan dari ' + source.invoiceNumber,
      }, userId) : null;
      const replacement = cancelling ? null : await tx.customerBalanceUse.create({
        data: { businessId, sourceInvoiceId, requestId: randomUUID(), payloadHash, kind: original.kind, method, date,
          cashAccountId: refundAccountId,
          reason, actorName: user.email, currencyCode: source.currencyCode, amount, targetPaymentId: payment?.id },
        select: historySelect,
      });
      const status = statusAfterSettlementChange(updatedSource);
      if (status !== source.status) {
        await tx.invoice.update({ where: { id: sourceInvoiceId, businessId }, data: { status } });
      }
      await tx.customerBalanceReversal.create({ data: {
        id: useId, businessId, sourceInvoiceId, requestId, payloadHash, originalRequestId: original.requestId,
        originalProof: JSON.stringify({ ...proof(original), receiptPublicId: null }), replacementId: replacement?.id,
        reason, actorName: user.email,
      } });
      await tx.auditLog.create({ data: { businessId, userId, action, resource: 'customer-balance', resourceId: useId,
        changes: JSON.stringify({ sourceInvoiceId, originalProofNumber, oldPaymentId: oldPayment?.id,
          cashAccountId: original.cashAccountId, replacementCashAccountId: refundAccountId,
          replacementId: replacement?.id, oldAmount: Number(original.amount), amount: Number(amount),
          targetInvoiceId, paymentId: payment?.id, currencyCode: source.currencyCode, method, reason }) } });
      return { action, originalProofNumber, replacement: replacement ? proof(replacement) : null };
    });
  }

  async review(user: CurrentUserData, sourceInvoiceId: string, input: BalanceInput, commit: boolean) {
    const date = validate(input, commit);
    const { businessId, userId } = user;
    const { kind, method, targetInvoiceId, reason, cashAccountId } = input;
    const requestId = input.requestId.toLowerCase();
    const amount = BigInt(input.amount);
    const selection = [businessId, userId, sourceInvoiceId, kind, method, targetInvoiceId, input.amount, input.date, reason,
      ...(cashAccountId === undefined ? [] : [cashAccountId])];
    const payloadHash = hash([selection, input.reviewVersion]);
    return this.db.$transaction(async tx => {
      if (commit) {
        if (await tx.customerBalanceReversal.findFirst({ where: { businessId, OR: [{ originalRequestId: requestId }, { requestId }] } })) {
          throw new ConflictException('Transaksi ini sudah dikoreksi atau dibatalkan. Muat ulang riwayat.');
        }
        const prior = await tx.customerBalanceUse.findUnique({
          where: { businessId_requestId: { businessId, requestId } }, select: { ...historySelect, payloadHash: true },
        });
        if (prior) {
          if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi saldo sudah digunakan untuk transaksi berbeda.');
          return proof(prior);
        }
      }
      const source = await tx.invoice.findFirst({
        where: { ...scope(user), id: sourceInvoiceId, status: { not: 'draft' } }, select: invoiceSelect,
      });
      if (!source) throw new NotFoundException('Faktur asal tidak ditemukan.');
      requireNoPendingPayment(source._count.paymentLinks);
      await assertPeriodOpen(tx, businessId, date);
      await assertCashAccount(tx, businessId, source.currencyCode, date, cashAccountId);
      if (input.date < earliestDate(source)) throw new ConflictException('Tanggal mendahului terbentuknya saldo atau transaksi saldo terakhir.');
      const available = getInvoiceBalance(source).overpaid;
      if (amount > available) throw new ConflictException('Nominal melebihi saldo pelanggan yang tersedia.');

      const target = targetInvoiceId && targetInvoiceId !== sourceInvoiceId ? await tx.invoice.findFirst({
        where: { ...scope(user), id: targetInvoiceId, customerId: source.customerId, currencyCode: source.currencyCode,
          status: { in: ['sent', 'partial'] } }, select: invoiceSelect,
      }) : null;
      if (kind === 'apply' && !target) throw new NotFoundException('Faktur tujuan pelanggan dengan mata uang yang sama tidak ditemukan.');
      if (target) {
        requireNoPendingPayment(target._count.paymentLinks);
        if (input.date < jakartaDateKey(target.issueDate)) throw new BadRequestException('Tanggal mendahului penerbitan faktur tujuan.');
      }
      const targetAmount = target ? convert(amount, source.currencyMinorUnit, target.currencyMinorUnit) : 0n;
      const remaining = target ? getInvoiceBalance(target).remaining : 0n;
      if (targetAmount > remaining) throw new ConflictException('Nominal melebihi sisa tagihan faktur tujuan.');
      const preview = {
        availableBefore: documentAmount(available), availableAfter: documentAmount(available - amount),
        targetInvoiceNumber: target?.invoiceNumber ?? null, targetMinorUnit: target?.currencyMinorUnit ?? null,
        targetAmount: target ? Number(targetAmount) : null, targetBefore: target ? documentAmount(remaining) : null,
        targetAfter: target ? documentAmount(remaining - targetAmount) : null,
      };
      const reviewVersion = hash([selection, preview, source.customerId, source.customer.name, source.invoiceNumber,
        source.currencyCode, source.currencyMinorUnit, source.balanceUses.map(use => use.id),
        source.payments.map(p => p.id).sort(), target?.payments.map(p => p.id).sort()]);
      if (!commit) return { ...preview, reviewVersion };
      if (input.reviewVersion !== reviewVersion) throw new ConflictException('Saldo atau faktur berubah. Tinjau ulang transaksi.');
      if (kind === 'refund') await checkCashOutflow(tx, businessId, cashAccountId, amount, source.currencyMinorUnit);

      const payment = target ? await this.payments.recordInTransaction(tx, businessId, target.id, {
        method: 'other', amount: Number(targetAmount), date: date.toISOString(), note: 'Saldo pelanggan dari ' + source.invoiceNumber,
      }, userId) : null;
      const use = await tx.customerBalanceUse.create({ data: {
        businessId, sourceInvoiceId, requestId, payloadHash, kind, method, date, reason, actorName: user.email, cashAccountId,
        currencyCode: source.currencyCode, amount, targetPaymentId: payment?.id,
      }, select: historySelect });
      await tx.auditLog.create({ data: { businessId, userId, action: kind, resource: 'customer-balance', resourceId: use.id,
        changes: JSON.stringify({ sourceInvoiceId, targetInvoiceId, targetPaymentId: payment?.id, amount: input.amount,
          currencyCode: source.currencyCode, date: input.date, method, cashAccountId, reason, proofNumber: balanceProofNumber(use.id) }) } });
      return proof(use);
    });
  }
}
