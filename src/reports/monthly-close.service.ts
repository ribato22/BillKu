import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from './reports.service';
import { reportDateRange, reportEndExclusive } from './report-period';
import { cashBook } from './cash-book';
import { currencyScale } from './report-currency';
import { documentAmount } from '../payments/payment-receipt';
import type { StockIssue } from './historical-inventory';
import { monthlyShifts } from './monthly-shifts';
import { archivedQris, closingQris, qrisTotals } from '../payments/qris-pending';

type Tx = Prisma.TransactionClient;
export interface CloseRequest {
  month: string;
  action: 'close' | 'reopen';
  requestId: string;
  expectedVersion: string;
  acknowledgeWarnings?: boolean;
  cashCounts?: { accountId: string; amount: string }[];
  bankBalances?: { accountId: string; amount: string }[];
  reason?: string;
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const historyFields = { id: true, action: true, month: true, reason: true, createdAt: true, actorName: true } as const;
const transactionOptions = { timeout: 30000 };

function monthRange(month: string) {
  if (typeof month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new BadRequestException('Pilih bulan dengan format YYYY-MM.');
  }
  const [year, number] = month.split('-').map(Number);
  return { from: month + '-01', to: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
}

async function owner(tx: Tx, user: CurrentUserData) {
  const business = await tx.business.findFirst({ where: { id: user.businessId, userId: user.userId },
    select: { defaultCurrencyCode: true, closingRevision: true, closedThrough: true, user: { select: { email: true } } } });
  if (!business) throw new ForbiddenException('Hanya pemilik usaha yang dapat mengelola tutup buku.');
  return business;
}

@Injectable()
export class MonthlyCloseService {
  constructor(private db: PrismaService, private reports: ReportsService) {}

  private async review(tx: Tx, businessId: string, business: Awaited<ReturnType<typeof owner>>, month: string) {
    const { from, to } = monthRange(month);
    const { closedThrough, closingRevision, defaultCurrencyCode } = business;
    const previous = new Date(from);
    previous.setUTCMonth(previous.getUTCMonth() - 1);
    const today = jakartaDateKey(new Date());
    const canClose = month < today.slice(0, 7) &&
      (!closedThrough || closedThrough === previous.toISOString().slice(0, 7));
    const canReopen = closedThrough === month;
    const through = reportDateRange(undefined, to);
    const priorDay = new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10);
    const [invoices, expenses, orders, openings, stock, sales, draftCount, unmatchedCount, pendingGatewayCount] = await Promise.all([
      tx.invoice.groupBy({ by: ['currencyCode'], where: { businessId, status: { not: 'draft' } } }),
      tx.expense.groupBy({ by: ['currencyCode'], where: { businessId } }),
      tx.purchaseOrder.groupBy({ by: ['currencyCode'], where: { businessId } }),
      tx.openingBalance.groupBy({ by: ['currencyCode'], where: { businessId, date: through } }),
      tx.stockMovement.groupBy({ by: ['currencyCode'], where: { businessId, currencyCode: { not: null }, currentStock: { gt: 0 } } }),
      tx.pOSTransaction.groupBy({ by: ['currencyCode'], where: { businessId, session: { businessId }, voidedAt: null, createdAt: through,
        currencyCode: { not: null }, currencyMinorUnit: { not: null } } }),
      tx.invoice.count({ where: { businessId, status: 'draft', issueDate: through } }),
      tx.bankStatementEntry.count({ where: { businessId, invoiceId: null, recordId: null, allocations: { none: {} }, date: through } }),
      tx.pendingGatewayPayment.count({ where: { processedAt: null, link: { invoice: { businessId } },
        OR: [{ paidAt: through }, { link: { invoice: { status: 'draft',
          OR: [{ issueDate: through }, { payments: { some: { date: through } } }] } } }] } }),
    ]);
    const currencies = new Set([defaultCurrencyCode, ...[...invoices, ...expenses, ...orders, ...openings].map(r => r.currencyCode)]);
    for (const { currencyCode } of [...stock, ...sales]) if (currencyCode) currencies.add(currencyCode);
    const reports = [];
    const checks = [];
    const locked = closedThrough && month <= closedThrough ? await archivedQris(tx, businessId, month) : null;
    const pending = locked ? [...locked.values()] : await closingQris(tx, businessId,
      new Date(to > today ? today : to), closedThrough);
    let reviewRequired = pending.length > 0;
    let missingCostCount = 0;
    for (const currencyCode of [...currencies].sort()) {
      const options = { from, to, currencyCode };
      const profitLoss = await this.reports.getProfitLoss(businessId, options, tx);
      const cashFlow = await this.reports.getCashFlowStatement(businessId, options, tx);
      const ledger = await this.reports.getGeneralLedger(businessId, { ...options, limit: Number.MAX_SAFE_INTEGER }, tx);
      // The very first close also locks older entries which might need a cost backfill.
      const checked = !closedThrough ? await this.reports.getProfitLoss(businessId, { to, currencyCode }, tx) : profitLoss;
      missingCostCount += Math.max(checked.missingCostCount, profitLoss.missingCostCount);
      // Keep the archived position and its preview hash fixed at month-end WIB.
      const asOf = to > today ? today : to;
      const stockIssues: StockIssue[] = [];
      const balanceSheet = await this.reports.getBalanceSheet(businessId, currencyCode, asOf, tx, stockIssues);
      const book = await cashBook(tx, businessId, balanceSheet, reportEndExclusive(reportDateRange(undefined, asOf))!, locked);
      // Opening balances effective this month are not operating cash movements.
      // Compare in the book's units, which may include extra statement precision.
      let cashReconciliation;
      if (month < today.slice(0, 7)) {
        const prior = priorDay.startsWith('0') ? null : await this.reports.getBalanceSheet(businessId, currencyCode, priorDay, tx);
        const scale = (amount: string | number, digits: number) => BigInt(amount) * currencyScale(digits, book.currencyMinorUnit);
        const opening = prior ? scale(prior.assets.cash, prior.currencyMinorUnit) : 0n;
        const openingAdjustments = scale(balanceSheet.openingCash, balanceSheet.currencyMinorUnit)
          - (prior ? scale(prior.openingCash, prior.currencyMinorUnit) : 0n);
        const netFlow = scale(cashFlow.netCashFlow, cashFlow.currencyMinorUnit);
        const expected = opening + openingAdjustments + netFlow;
        const difference = BigInt(book.cash) - expected;
        cashReconciliation = { opening: documentAmount(opening), openingAdjustments: documentAmount(openingAdjustments),
          netFlow: documentAmount(netFlow), expected: documentAmount(expected), actual: book.cash, difference: documentAmount(difference) };
      }
      const accounts = book.accounts.map(row => ({
        id: row.id, account: row.account, kind: row.kind, balance: row.book.balance,
        ...(row.statement?.count && { statementBalance: row.statement.balance }),
      }));
      const unassignedCount = new Set(book.unassigned.entries.filter(r => BigInt(r.net) !== 0n).map(r => r.group)).size;
      if (stockIssues.length || book.transit.length || BigInt(book.difference) !== 0n ||
          (accounts.length && unassignedCount) ||
          accounts.some(a => a.statementBalance !== undefined && BigInt(a.statementBalance) !== BigInt(a.balance))) {
        reviewRequired = true;
      }
      checks.push({ currencyCode, currencyMinorUnit: book.currencyMinorUnit, accounts, transit: book.transit, cashReconciliation, bankVerification: true,
        stock: stockIssues.sort((a, b) => a.id.localeCompare(b.id)), unassignedCount,
        unassignedBalance: book.unassigned.balance, difference: book.difference });
      reports.push({ currencyCode, currencyMinorUnit: profitLoss.currencyMinorUnit, profitLoss, cashFlow, ledger, balanceSheet });
    }
    // Unidentified receipts cannot be attributed to an individual currency.
    // Use the shared cutoff count once, even when several currencies are active.
    const legacyPosCount = reports[0].balanceSheet.legacyPosCount;
    if (legacyPosCount) reviewRequired = true;
    const { shifts, version: shiftVersion } = await monthlyShifts(tx, businessId, from, to);
    const snapshot = { month, reports, missingCostCount, draftCount, unmatchedCount, pendingGatewayCount, checks, reviewRequired, shifts,
      ...(pending.length && { pendingQris: pending, pendingQrisTotals: qrisTotals(pending) }),
      ...(legacyPosCount && { legacyPosCount }) };
    const inconsistent = checks.some(c => BigInt(c.cashReconciliation?.difference ?? 0) !== 0n);
    return { ...snapshot, closedThrough,
      canClose: canClose && !pendingGatewayCount && !inconsistent && !shifts?.openCount && !shifts?.unresolvedCount,
      canReopen, version: hash([businessId, closingRevision, snapshot, ...(shiftVersion ? [shiftVersion] : [])]) };
  }

  async preview(user: CurrentUserData, month: string) {
    return this.db.$transaction(async tx => {
      const business = await owner(tx, user);
      const result = await this.review(tx, user.businessId, business, month);
      const history = await tx.monthlyClosure.findMany({ where: { businessId: user.businessId },
        orderBy: { revision: 'desc' }, select: historyFields });
      // The preview needs totals only. Entries remain available in the immutable archive.
      return { ...result, history, reports: result.reports.map(r => ({ ...r, ledger: { summary: r.ledger.summary } })) };
    }, transactionOptions);
  }

  async findRequest(user: CurrentUserData, key: string) {
    if (!isUUID(key)) throw new BadRequestException('Referensi tutup buku tidak valid.');
    return this.db.$transaction(async tx => {
      await owner(tx, user);
      // A later close or reopen may have changed the lock. Return only the
      // original action so a status check never replays a period change.
      const event = await tx.monthlyClosure.findUnique({
        where: { businessId_requestId: { businessId: user.businessId, requestId: key.toLowerCase() } },
        select: { id: true, actorId: true, month: true, action: true },
      });
      if (!event) return { status: 'missing' };
      if (event.actorId !== user.userId) throw new ConflictException('Referensi tutup buku sudah dipakai.');
      return { status: 'saved', id: event.id, month: event.month, action: event.action };
    });
  }

  async archive(user: CurrentUserData, id: string) {
    const row = await this.db.monthlyClosure.findFirst({
      where: { id, businessId: user.businessId, business: { userId: user.userId }, action: 'close' },
      select: { ...historyFields, snapshot: true },
    });
    if (!row?.snapshot) throw new NotFoundException('Arsip tutup buku tidak ditemukan.');
    const { snapshot, ...meta } = row;
    return { ...JSON.parse(snapshot), ...meta };
  }

  async save(user: CurrentUserData, input: CloseRequest) {
    const { businessId, userId } = user;
    const { action, month, expectedVersion, acknowledgeWarnings } = input;
    const requestId = input.requestId.toLowerCase();
    const reason = input.reason?.trim() || null;
    if (!['close', 'reopen'].includes(action) || (action === 'reopen' && !reason) || (reason && reason.length > 300)) {
      throw new BadRequestException('Untuk membuka kembali buku, isi alasan hingga 300 karakter.');
    }
    const actual = new Map<string, string>();
    for (const row of input.cashCounts ?? []) {
      if (action !== 'close' || !row?.accountId || actual.has(row.accountId) || typeof row.amount !== 'string' ||
          !/^(0|[1-9]\d{0,29})$/.test(row.amount)) throw new BadRequestException('Periksa nominal kas aktual per rekening.');
      actual.set(row.accountId, row.amount);
    }
    const bank = new Map<string, string>();
    for (const row of input.bankBalances ?? []) {
      if (action !== 'close' || !row?.accountId || bank.has(row.accountId) || typeof row.amount !== 'string' ||
          !/^(0|-?[1-9]\d{0,29})$/.test(row.amount)) throw new BadRequestException('Periksa saldo akhir per rekening bank.');
      bank.set(row.accountId, row.amount);
    }
    // Keep the original hash for exact retries from older clients.
    const payloadHash = hash([userId, action, month, expectedVersion, acknowledgeWarnings === true, reason,
      ...(actual.size ? [[...actual].sort(([a], [b]) => a.localeCompare(b))] : []),
      ...(bank.size ? [{ bank: [...bank].sort(([a], [b]) => a.localeCompare(b)) }] : [])]);
    return this.db.$transaction(async tx => {
      const business = await owner(tx, user);
      const prior = await tx.monthlyClosure.findUnique({ where: { businessId_requestId: { businessId, requestId } },
        select: { id: true, closedThrough: true, payloadHash: true } });
      if (prior) {
        if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi tutup buku sudah dipakai.');
        return { id: prior.id, closedThrough: prior.closedThrough };
      }
      // Re-read the reports while holding the same transaction as the lock and archive.
      const reviewed = await this.review(tx, businessId, business, month);
      if (expectedVersion !== reviewed.version) throw new ConflictException('Data berubah. Tinjau ulang laporan sebelum melanjutkan.');
      const closing = action === 'close';
      if (closing && reviewed.checks.some(c => BigInt(c.cashReconciliation?.difference ?? 0) !== 0n)) {
        throw new ConflictException('Periksa selisih antara Arus Kas dan Neraca sebelum menutup bulan ini.');
      }
      if (closing && reviewed.pendingGatewayCount) {
        throw new ConflictException('Selesaikan pembayaran Midtrans yang tertunda sebelum menutup bulan ini.');
      }
      if (closing && (reviewed.shifts?.openCount || reviewed.shifts?.unresolvedCount)) {
        throw new ConflictException('Tutup sif yang masih aktif dan tinjau selisih kas di Kasir sebelum menutup bulan ini.');
      }
      if (closing ? !reviewed.canClose : !reviewed.canReopen) {
        throw new ConflictException('Tutup bulan yang sudah selesai secara berurutan. Hanya bulan terakhir yang dapat dibuka kembali.');
      }
      const { missingCostCount, unmatchedCount, draftCount, legacyPosCount } = reviewed;
      let reviewRequired = reviewed.reviewRequired;
      const checks = reviewed.checks.map(check => ({ ...check, accounts: check.accounts.map(a => {
        const amounts = a.kind === 'bank' ? bank : actual;
        const amount = amounts.get(a.id);
        if (amount === undefined) {
          if (closing && a.kind === 'bank') reviewRequired = true;
          return a;
        }
        amounts.delete(a.id);
        if (BigInt(amount) !== BigInt(a.balance)) reviewRequired = true;
        return { ...a, actual: amount };
      }) }));
      if (actual.size) throw new BadRequestException('Rekening kas tidak ada di periode ini.');
      if (bank.size) throw new BadRequestException('Rekening bank tidak ada di periode ini.');
      if (closing && (missingCostCount || unmatchedCount || draftCount || reviewRequired) && acknowledgeWarnings !== true) {
        throw new ConflictException('Periksa dan konfirmasi catatan yang belum lengkap.');
      }
      let closedThrough: string | null = month;
      if (!closing) {
        const last = await tx.monthlyClosure.findFirstOrThrow({ where: { businessId, month, action: 'close' },
          orderBy: { revision: 'desc' }, select: { previousMonth: true } });
        closedThrough = last.previousMonth;
      }
      const revision = business.closingRevision + 1;
      const changed = await tx.business.updateMany({ where: { id: businessId, userId, closingRevision: business.closingRevision },
        data: { closedThrough, closingRevision: revision } });
      if (!changed.count) throw new ConflictException('Status bulan berubah. Muat ulang laporan.');
      const event = await tx.monthlyClosure.create({ data: {
        businessId, requestId, payloadHash, revision, action, month, reason, closedThrough, previousMonth: business.closedThrough,
        actorId: userId, actorName: business.user.email,
        snapshot: closing ? JSON.stringify({ month, timeZone: 'Asia/Jakarta', reports: reviewed.reports,
          checks, shifts: reviewed.shifts, pendingQris: reviewed.pendingQris, pendingQrisTotals: reviewed.pendingQrisTotals,
          reviewRequired, acknowledged: acknowledgeWarnings === true,
          missingCostCount, unmatchedCount, draftCount, legacyPosCount }) : null,
      }, select: { id: true, closedThrough: true } });
      await tx.auditLog.create({ data: { businessId, userId, action, resource: 'monthly-close', resourceId: event.id,
        changes: JSON.stringify({ revision, month, previousMonth: business.closedThrough, closedThrough, reason,
          missingCostCount, unmatchedCount, draftCount, legacyPosCount, reviewRequired, acknowledged: acknowledgeWarnings === true }) } });
      return event;
    }, transactionOptions);
  }
}
