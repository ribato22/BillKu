import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { digest, inInvoiceUnits } from '../payments/bank-match';
import { matchAuditId } from '../payments/bank-correction';
import { PrismaService } from '../prisma/prisma.service';
import { assertOwner } from './opening-balances.service';
import { catalogCurrency } from './report-currency';

type Tx = Prisma.TransactionClient;

export class TransferInput {
  @IsUUID() requestId!: string;
  @IsString() @MaxLength(128) sourceId!: string;
  @IsString() @MaxLength(128) targetId!: string;
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/) date!: string;
  @Transform(({ obj }) => obj.amount) @IsInt() @Min(1) amount!: number;
  @Transform(({ obj }) => obj.fee) @IsInt() @Min(0) fee!: number;
  @IsOptional() @IsString() @MaxLength(128) outgoingId?: string;
  @IsOptional() @IsString() @MaxLength(128) incomingId?: string;
  @IsOptional() @IsString() @MaxLength(128) existingId?: string;
}

const pairKinds = ['internalOut', 'internalIn'];
type Suggestion = Required<Omit<TransferInput, 'requestId' | 'existingId'>> & {
  outgoingReference: string; incomingReference: string; existingId?: string;
};

async function options(tx: Tx, businessId: string, code: string) {
  const scope = await catalogCurrency(tx, businessId, code);
  const where = { businessId, currencyCode: scope.currencyCode };
  const [accounts, bank, transfers, business] = await Promise.all([
    tx.openingBalance.findMany({ where: { ...where, kind: 'bank' } }),
    tx.bankStatementEntry.findMany({ where: { ...where, OR: [
      { recordKind: { in: pairKinds } }, { recordId: null, invoiceId: null, paymentId: null, allocations: { none: {} } },
    ] }, orderBy: [{ date: 'desc' }, { id: 'asc' }] }),
    tx.internalTransfer.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] }),
    tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { closedThrough: true } }),
  ]);
  const paired = new Set(bank.map(row => row.recordId).filter(Boolean));
  const linkedFees = new Set((await tx.bankStatementEntry.findMany({ where: {
    ...where, recordKind: 'expense', recordId: { in: transfers.flatMap(t => t.feeExpenseId ? [t.feeExpenseId] : []) },
  }, select: { recordId: true } })).map(row => row.recordId));
  const separateFees = new Set(transfers.filter(t => t.feeExpenseId && linkedFees.has(t.feeExpenseId)).map(t => t.id));
  const history = transfers.map(t => ({ sourceId: t.sourceId, targetId: t.targetId, id: t.id,
    amount: Number(t.amount), fee: Number(t.fee), date: jakartaDateKey(t.date), paired: paired.has(t.id) }));
  const byKey = new Map(accounts.map(a => [a.accountKey, a]));
  const today = jakartaDateKey(new Date());
  const days = new Map<string, { id: string; reference: string; account: string; amount: number; debit: boolean }[]>();
  for (const row of bank) {
    if (row.recordId) continue;
    const date = jakartaDateKey(row.date);
    const account = byKey.get(row.accountKey);
    if (date > today || date.slice(0, 7) <= (business.closedThrough ?? '') || !account || jakartaDay(row.date) < jakartaDay(account.date)) continue;
    const amount = inInvoiceUnits(row, scope);
    if (!amount || amount > BigInt(Number.MAX_SAFE_INTEGER)) continue;
    const rows = days.get(date) ?? [];
    rows.push({ account: account.id, amount: Number(amount), id: row.id, reference: row.reference, debit: row.direction === 'outgoing' });
    days.set(date, rows);
  }
  const suggestions: Suggestion[] = [];
  for (const [date, rows] of days) {
    const credits = rows.filter(r => !r.debit);
    for (const out of rows.filter(r => r.debit)) {
      for (const incoming of credits) {
        if (out.account === incoming.account || out.amount < incoming.amount) continue;
        const fee = out.amount - incoming.amount;
        const recorded = history.filter(t => !t.paired && t.sourceId === out.account && t.targetId === incoming.account &&
          t.date === date && t.amount === incoming.amount);
        // A separate bank fee can leave equal principal entries on both sides.
        // A different combined charge requires review, never a second transfer.
        const matches = recorded.filter(t => !fee || (t.fee === fee && !separateFees.has(t.id)));
        if (recorded.length && !matches.length) continue;
        // A small difference may be a fee. Never book it without an explicit review.
        if (!matches.length && fee > incoming.amount / 10) continue;
        const pair = { sourceId: out.account, targetId: incoming.account, date, amount: incoming.amount, fee,
          outgoingId: out.id, incomingId: incoming.id, outgoingReference: out.reference, incomingReference: incoming.reference };
        if (matches.length) for (const t of matches) suggestions.push({ ...pair, fee: t.fee, existingId: t.id });
        else suggestions.push(pair);
      }
    }
  }
  suggestions.sort((a, b) => Number(!!b.existingId) - Number(!!a.existingId) || a.fee - b.fee);
  return { suggestions, history };
}

@Injectable()
export class InternalTransfersService {
  constructor(private db: PrismaService) {}

  list(user: CurrentUserData, code: string) {
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      return options(tx, user.businessId, code);
    });
  }

  save(user: CurrentUserData, dto: TransferInput) {
    const { businessId, userId } = user;
    const { sourceId, targetId, amount, fee, outgoingId, incomingId, existingId } = dto;
    const requestId = dto.requestId.toLowerCase();
    const date = new Date(dto.date);
    const pair = outgoingId !== undefined || incomingId !== undefined || existingId !== undefined;
    if (!sourceId || !targetId || sourceId === targetId || !Number.isSafeInteger(amount + fee) || amount < 1 || fee < 0 ||
        !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dto.date || dto.date > jakartaDateKey(new Date()) ||
        (pair && (!outgoingId || !incomingId || outgoingId === incomingId))) {
      throw new BadRequestException('Periksa kedua rekening, tanggal transfer, nominal dan biaya.');
    }
    const payloadHash = digest([sourceId, targetId, amount, fee, dto.date, outgoingId, incomingId, existingId]);
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const auditId = 'internal:' + businessId + ':' + requestId;
      const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
      if (prior) {
        if (prior.businessId !== businessId || !prior.changes || JSON.parse(prior.changes).payloadHash !== payloadHash) {
          throw new ConflictException('Referensi transfer sudah dipakai.');
        }
        return { id: prior.resourceId };
      }
      await assertPeriodOpen(tx, businessId, date);
      const accounts = await tx.openingBalance.findMany({ where: { businessId, id: { in: [sourceId, targetId] } } });
      const from = accounts.find(a => a.id === sourceId), to = accounts.find(a => a.id === targetId);
      if (!from || !to) throw new NotFoundException('Rekening tidak ditemukan.');
      if (from.currencyCode !== to.currencyCode || accounts.some(a => jakartaDay(a.date) > jakartaDay(date))) {
        throw new BadRequestException('Mata uang harus sama dan tanggal tidak boleh sebelum saldo awal.');
      }
      const currencyCode = from.currencyCode;
      if (pair) {
        const { suggestions } = await options(tx, businessId, currencyCode);
        if (!suggestions.some(s => s.outgoingId === outgoingId && s.incomingId === incomingId && s.existingId === existingId &&
          s.sourceId === sourceId && s.targetId === targetId && s.date === dto.date && s.amount === amount && s.fee === fee)) {
          throw new ConflictException('Pasangan mutasi berubah. Periksa kembali nominal, biaya, dan rekening.');
        }
      }
      let id = existingId;
      if (!id) {
        const expense = fee ? await tx.expense.create({ data: { businessId, categoryType: 'operational', amount: fee,
          date, currencyCode, cashAccountId: sourceId, description: 'Biaya transfer ' + from.account + ' → ' + to.account } }) : null;
        id = (await tx.internalTransfer.create({ data: { businessId, requestId, payloadHash, sourceId, targetId, amount, fee,
          date, currencyCode, actorId: userId, feeExpenseId: expense?.id } })).id;
      }
      if (pair) {
        const label = from.account + ' → ' + to.account;
        for (const [entryId, kind] of [[outgoingId!, pairKinds[0]], [incomingId!, pairKinds[1]]]) {
          const row = await tx.bankStatementEntry.update({ where: { id: entryId, businessId, recordId: null,
            AND: [{ paymentId: null }], invoiceId: null, allocations: { none: {} } },
            data: { recordKind: kind, recordLabel: label, recordId: id, matchVersion: { increment: 1 } } });
          await tx.auditLog.create({ data: { id: matchAuditId(entryId, row.matchVersion), businessId, userId,
            resource: 'bank-reconciliation', resourceId: entryId, action: 'match',
            changes: JSON.stringify({ recordKind: kind, recordId: id, recordLabel: label }) } });
        }
      }
      await tx.auditLog.create({ data: { id: auditId, businessId, userId, resource: 'internal-transfer', resourceId: id,
        action: existingId ? 'match' : 'create', changes: JSON.stringify({ payloadHash, sourceId, targetId, amount, fee, outgoingId, incomingId }) } });
      return { id };
    }, { timeout: 30000 });
  }
}
