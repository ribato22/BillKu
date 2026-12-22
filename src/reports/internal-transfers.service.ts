import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IntersectionType } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { bankWindowDays, jakartaDateKey, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { digest, inInvoiceUnits } from '../payments/bank-match';
import { matchAuditId } from '../payments/bank-correction';
import { assertOutsideDrawer } from '../payments/cash-account';
import { PrismaService } from '../prisma/prisma.service';
import { documentAmount } from '../payments/payment-receipt';
import { checkCashDeltas } from '../pos/drawer-balance';
import { assertOwner, OpeningBalancesService, ReviewConfirmation } from './opening-balances.service';
import { catalogCurrency, currencyScale } from './report-currency';

type Tx = Prisma.TransactionClient;

function requestAuditId(businessId: string, key: string, correction = false) {
  return (correction ? 'revise-transfer:' : 'internal:') + businessId + ':' + key.toLowerCase();
}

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
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) pairVersion?: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) sourceVersion?: string;
}

export class TransferChange {
  @IsIn(['correct', 'cancel']) action!: 'correct' | 'cancel';
  @Transform(({ obj }) => obj.revision) @IsInt() @Min(0) revision!: number;
  @IsOptional() @IsString() @MaxLength(128) sourceId?: string;
  @IsOptional() @IsString() @MaxLength(128) targetId?: string;
  @IsOptional() @Transform(({ obj }) => obj.amount) @IsInt() @Min(1) amount?: number;
  @IsOptional() @Transform(({ obj }) => obj.fee) @IsInt() @Min(0) fee?: number;
}

export class ConfirmTransferChange extends IntersectionType(TransferChange, ReviewConfirmation) {}

type Terms = Pick<TransferInput, 'sourceId' | 'targetId' | 'amount' | 'fee'>;

function replacement(dto: TransferChange): Terms | null {
  const { sourceId, targetId, amount, fee } = dto;
  if (dto.action === 'cancel') {
    if ([sourceId, targetId, amount, fee].some(v => v !== undefined)) {
      throw new BadRequestException('Pembatalan tidak dapat mengubah rincian transfer.');
    }
    return null;
  }
  if (!sourceId || !targetId || sourceId === targetId || typeof amount !== 'number' || typeof fee !== 'number' ||
      !Number.isSafeInteger(amount) || amount < 1 || !Number.isSafeInteger(fee) || fee < 0 || !Number.isSafeInteger(amount + fee)) {
    throw new BadRequestException('Periksa rekening, nominal, dan biaya transfer.');
  }
  return { sourceId, targetId, amount, fee };
}

const pairKinds = ['internalOut', 'internalIn'];
type Suggestion = Required<Omit<TransferInput, 'requestId' | 'existingId' | 'sourceVersion'>> & {
  outgoingReference: string; incomingReference: string; existingId?: string;
  outgoingDate: string; incomingDate: string;
};
type Leg = { id: string; reference: string; account: string; amount: number; version: number;
  day: number; date: string; opened: number };

async function options(tx: Tx, businessId: string, code: string) {
  const scope = await catalogCurrency(tx, businessId, code);
  const where = { businessId, currencyCode: scope.currencyCode };
  const [accounts, bank, transfers, business] = await Promise.all([
    tx.openingBalance.findMany({ where: { ...where, kind: 'bank' } }),
    tx.bankStatementEntry.findMany({ where: { ...where, OR: [
      { recordKind: { in: pairKinds } }, { recordId: null, invoiceId: null, paymentId: null, allocations: { none: {} } },
    ] }, orderBy: [{ date: 'desc' }, { id: 'asc' }] }),
    tx.internalTransfer.findMany({ where, include: { drawerMovement: { select: { id: true } } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] }),
    tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { closedThrough: true, closingRevision: true } }),
  ]);
  const paired = new Map<string, { outgoingDate?: string; incomingDate?: string }>();
  for (const row of bank) {
    if (!row.recordId) continue;
    const dates = paired.get(row.recordId) ?? {};
    if (row.recordKind === 'internalOut') dates.outgoingDate = jakartaDateKey(row.date);
    else dates.incomingDate = jakartaDateKey(row.date);
    paired.set(row.recordId, dates);
  }
  const linkedFees = new Set((await tx.bankStatementEntry.findMany({ where: {
    ...where, recordKind: 'expense', recordId: { in: transfers.flatMap(t => t.feeExpenseId ? [t.feeExpenseId] : []) },
  }, select: { recordId: true } })).map(row => row.recordId));
  const separateFees = new Set(transfers.filter(t => t.feeExpenseId && linkedFees.has(t.feeExpenseId)).map(t => t.id));
  const events = await tx.auditLog.findMany({ where: { businessId, resource: 'internal-transfer',
    action: { in: ['correct', 'cancel'] }, resourceId: { in: transfers.map(t => t.id) } },
    select: { resourceId: true, createdAt: true, action: true, changes: true }, orderBy: { createdAt: 'desc' } });
  const history = transfers.map(t => ({ sourceId: t.sourceId, targetId: t.targetId, id: t.id,
    ...(t.drawerMovement && { drawerLinked: true }),
    amount: Number(t.amount), fee: Number(t.fee), date: jakartaDateKey(t.date), paired: paired.has(t.id), ...paired.get(t.id),
    revision: t.revision, cancelled: !!t.cancelledAt, cancelledAt: t.cancelledAt, feeLinked: separateFees.has(t.id),
    changes: events.filter(e => e.resourceId === t.id).map(event => {
      const { actorName, reason, before, after, revision } = JSON.parse(event.changes!);
      return { action: event.action, actorName, reason, before, after, revision, createdAt: event.createdAt };
    }).sort((a, b) => b.revision - a.revision),
  }));
  const byKey = new Map(accounts.map(a => [a.accountKey, a]));
  const today = jakartaDateKey(new Date());
  const open = (date: string) => date <= today && date.slice(0, 7) > (business.closedThrough ?? '');
  const debits: Leg[] = [];
  const credits = new Map<number, Leg[]>();
  for (const row of bank) {
    if (row.recordId) continue;
    const date = jakartaDateKey(row.date);
    const account = byKey.get(row.accountKey);
    if (!open(date) || !account || jakartaDay(row.date) < jakartaDay(account.date)) continue;
    const amount = inInvoiceUnits(row, scope);
    if (!amount || amount > BigInt(Number.MAX_SAFE_INTEGER)) continue;
    const leg = { account: account.id, amount: Number(amount), id: row.id, reference: row.reference,
      day: jakartaDay(row.date), date, opened: jakartaDay(account.date), version: row.matchVersion };
    if (row.direction === 'outgoing') debits.push(leg);
    else {
      const rows = credits.get(leg.day) ?? [];
      rows.push(leg);
      credits.set(leg.day, rows);
    }
  }
  const pending = new Map<string, typeof transfers>();
  const principal = (from: string, to: string, amount: number) => JSON.stringify([from, to, amount]);
  for (const transfer of transfers) {
    if (transfer.cancelledAt || paired.has(transfer.id)) continue;
    const key = principal(transfer.sourceId, transfer.targetId, Number(transfer.amount));
    const rows = pending.get(key) ?? [];
    rows.push(transfer);
    pending.set(key, rows);
  }
  const suggestions: Suggestion[] = [];
  for (const out of debits) {
    for (let offset = -bankWindowDays; offset <= bankWindowDays; offset++) {
      for (const incoming of credits.get(out.day + offset) ?? []) {
        if (out.account === incoming.account || out.amount < incoming.amount) continue;
        const fee = out.amount - incoming.amount;
        const pair = { sourceId: out.account, targetId: incoming.account, amount: incoming.amount,
          outgoingDate: out.date, incomingDate: incoming.date,
          outgoingId: out.id, incomingId: incoming.id, outgoingReference: out.reference, incomingReference: incoming.reference };
        const version = [businessId, business.closingRevision, out, incoming];
        const opened = Math.max(out.opened, incoming.opened);
        let recorded = false;
        for (const t of pending.get(principal(out.account, incoming.account, incoming.amount)) ?? []) {
          const booked = jakartaDay(t.date);
          const debitGap = Math.abs(booked - out.day), creditGap = Math.abs(booked - incoming.day);
          if (Math.min(debitGap, creditGap) > bankWindowDays) continue;
          // One plausible leg blocks a duplicate. Linking needs both bank dates,
          // the original booking and any combined fee to agree.
          recorded = true;
          const date = jakartaDateKey(t.date);
          if (Math.max(debitGap, creditGap) > bankWindowDays || !open(date) || booked < opened) continue;
          if (fee && (Number(t.fee) !== fee || separateFees.has(t.id))) continue;
          suggestions.push({ ...pair, date, fee: Number(t.fee), existingId: t.id,
            pairVersion: digest([...version, t.id, t.revision, date, Number(t.fee), separateFees.has(t.id)]) });
        }
        // Book a new transfer on the debit date. A small difference can be a fee.
        if (!recorded && out.day >= opened && fee <= incoming.amount / 10) {
          suggestions.push({ ...pair, date: out.date, fee, pairVersion: digest(version) });
        }
      }
    }
  }
  suggestions.sort((a, b) => Number(!!b.existingId) - Number(!!a.existingId) ||
    Number(a.incomingDate !== a.outgoingDate) - Number(b.incomingDate !== b.outgoingDate) || a.fee - b.fee);
  return { suggestions, history };
}

@Injectable()
export class InternalTransfersService {
  constructor(private db: PrismaService, private openings: OpeningBalancesService) {}

  list(user: CurrentUserData, code: string) {
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      return options(tx, user.businessId, code);
    });
  }

  findRequest(user: CurrentUserData, key: string, correctionId?: string) {
    const { businessId } = user;
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      // Pairing a bank entry to an existing transfer and revising it both
      // preserve the creation key. Their own keys live in the atomic audit log.
      const event = await tx.auditLog.findUnique({
        where: { id: requestAuditId(businessId, key, !!correctionId), businessId, resource: 'internal-transfer' },
        select: { resourceId: true },
      });
      if (correctionId && event && event.resourceId !== correctionId) {
        throw new ConflictException('Referensi koreksi tidak cocok dengan transfer ini.');
      }
      const select = { id: true };
      const transfer = event
        ? await tx.internalTransfer.findUnique({ where: { id: event.resourceId, businessId }, select })
        : !correctionId && await tx.internalTransfer.findUnique({
          where: { businessId_requestId: { businessId, requestId: key.toLowerCase() } }, select,
        });
      if (transfer) return { status: 'saved', transferId: transfer.id };
      return { status: event ? 'deleted' : 'missing', transferId: null };
    });
  }

  revise(user: CurrentUserData, id: string, dto: TransferChange, confirm?: ReviewConfirmation) {
    const { businessId, userId } = user;
    const { action, revision } = dto;
    const reason = confirm?.reason.trim();
    const after = replacement(dto);
    if (confirm && !reason) throw new BadRequestException('Isi alasan perubahan transfer.');
    return this.db.$transaction(async tx => {
      const actorName = await assertOwner(tx, user);
      const auditId = confirm && requestAuditId(businessId, confirm.requestId, true);
      const payloadHash = digest([id, action, revision, after, reason, confirm?.reviewVersion]);
      if (auditId) {
        const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
        if (prior) {
          if (prior.businessId !== businessId || !prior.changes || JSON.parse(prior.changes).payloadHash !== payloadHash) {
            throw new ConflictException('Referensi koreksi transfer sudah dipakai.');
          }
          return { id };
        }
      }
      const transfer = await tx.internalTransfer.findFirst({ where: { businessId, id },
        include: { feeExpense: true, drawerMovement: { select: { id: true } } } });
      if (!transfer) throw new NotFoundException('Transfer tidak ditemukan.');
      if (transfer.drawerMovement) throw new ConflictException('Mutasi laci kasir tidak dapat dikoreksi atau dibatalkan secara terpisah.');
      if (transfer.cancelledAt || transfer.revision !== revision) throw new ConflictException('Transfer dibatalkan atau sudah berubah.');
      const { sourceId, targetId, feeExpense, feeExpenseId, date, currencyCode } = transfer;
      await assertPeriodOpen(tx, businessId, date);
      await assertOutsideDrawer(tx, businessId, sourceId, targetId, after?.sourceId, after?.targetId);
      const linked = await tx.bankStatementEntry.findFirst({ where: { businessId, OR: [
        { recordKind: { in: pairKinds }, recordId: id },
        ...(feeExpenseId ? [{ recordKind: 'expense', recordId: feeExpenseId }] : []),
      ] }, select: { id: true } });
      if (linked) throw new ConflictException('Lepaskan pencocokan transfer dan biayanya di Rekonsiliasi sebelum mengubahnya.');
      if (feeExpense ? feeExpense.amount !== transfer.fee || feeExpense.businessId !== businessId ||
          feeExpense.cashAccountId !== sourceId || feeExpense.currencyCode !== currencyCode || feeExpense.date.getTime() !== date.getTime()
          : transfer.fee !== 0n) {
        throw new ConflictException('Pengeluaran biaya tidak sesuai dengan transfer. Periksa kembali catatannya.');
      }
      const before = { sourceId, targetId, amount: Number(transfer.amount), fee: Number(transfer.fee) };
      if (after && before.sourceId === after.sourceId && before.targetId === after.targetId &&
          before.amount === after.amount && before.fee === after.fee) {
        throw new BadRequestException('Tidak ada perubahan transfer.');
      }
      const book = await this.openings.books(tx, businessId, currencyCode);
      const { currencyMinorUnit, catalogMinorUnit } = book;
      const scale = currencyScale(catalogMinorUnit, currencyMinorUnit);
      const delta = new Map<string, bigint>();
      const add = (account: string, value: bigint) => delta.set(account, (delta.get(account) ?? 0n) + value);
      // Undo the original two legs and expense, then apply the new terms once.
      add(sourceId, transfer.amount + transfer.fee);
      add(targetId, -transfer.amount);
      if (after) {
        add(after.sourceId, -BigInt(after.amount + after.fee));
        add(after.targetId, BigInt(after.amount));
      }
      const accounts = Array.from(delta, ([key, change]) => {
        const a = book.accounts.find(account => account.id === key);
        if (!a || a.date > jakartaDateKey(date)) {
          throw new BadRequestException('Gunakan rekening dengan mata uang yang sama dan aktif pada tanggal transfer.');
        }
        return { id: key, account: a.account, before: a.book.balance,
          after: documentAmount(BigInt(a.book.balance) + change * scale), version: a.version };
      });
      const { counterBalances: cashChecks, versions } = await checkCashDeltas(tx, businessId,
        { code: currencyCode, minorUnit: catalogMinorUnit }, delta, true, transfer.createdAt, date);
      const preview = { date: jakartaDateKey(date), currencyCode, currencyMinorUnit, catalogMinorUnit, before, after, accounts,
        ...(cashChecks.length && { cashChecks }) };
      const reviewVersion = digest([businessId, id, revision, feeExpenseId, preview, ...versions]);
      if (!confirm || !auditId) return { ...preview, reviewVersion };
      if (confirm.reviewVersion !== reviewVersion) throw new ConflictException('Transfer atau saldo berubah. Tinjau kembali sebelum menyimpan.');

      let nextFeeId: string | null = null;
      if (after?.fee) {
        const name = (key: string) => accounts.find(a => a.id === key)!.account;
        const charge = { cashAccountId: after.sourceId, amount: after.fee,
          description: 'Biaya transfer ' + name(after.sourceId) + ' → ' + name(after.targetId) };
        const expense = feeExpenseId
          ? await tx.expense.update({ where: { businessId, id: feeExpenseId }, data: charge })
          : await tx.expense.create({ data: { businessId, categoryType: 'operational', currencyCode, date, ...charge } });
        nextFeeId = expense.id;
      }
      const updated = await tx.internalTransfer.updateMany({ where: { id, businessId, revision, cancelledAt: null },
        data: { ...(after ?? { cancelledAt: new Date() }), revision: { increment: 1 }, feeExpenseId: nextFeeId } });
      if (updated.count !== 1) throw new ConflictException('Transfer sudah berubah. Muat ulang riwayat.');
      if (feeExpenseId && !nextFeeId) await tx.expense.delete({ where: { id: feeExpenseId, businessId } });
      await tx.auditLog.create({ data: { id: auditId, businessId, userId, resource: 'internal-transfer', resourceId: id,
        action, changes: JSON.stringify({ ...preview, actorName, reason, revision: revision + 1, payloadHash, feeExpenseId, nextFeeId }) } });
      return { id };
    }, { timeout: 30000 });
  }

  save(user: CurrentUserData, dto: TransferInput, preview = false) {
    const { businessId, userId } = user;
    const { sourceId, targetId, amount, fee, outgoingId, incomingId, existingId, pairVersion } = dto;
    const requestId = dto.requestId.toLowerCase();
    const date = new Date(dto.date);
    const pair = outgoingId !== undefined || incomingId !== undefined || existingId !== undefined || pairVersion !== undefined;
    if (!sourceId || !targetId || sourceId === targetId || !Number.isSafeInteger(amount + fee) || amount < 1 || fee < 0 ||
        !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dto.date || dto.date > jakartaDateKey(new Date()) ||
        (pair && (!outgoingId || !incomingId || outgoingId === incomingId))) {
      throw new BadRequestException('Periksa kedua rekening, tanggal transfer, nominal dan biaya.');
    }
    const payloadHash = digest([sourceId, targetId, amount, fee, dto.date, outgoingId, incomingId, existingId,
      ...(pairVersion !== undefined ? [pairVersion] : [])]);
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const auditId = requestAuditId(businessId, requestId);
      const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
      if (prior) {
        if (preview) throw new ConflictException('Periksa transfer yang sudah tersimpan.');
        if (prior.businessId !== businessId || !prior.changes || JSON.parse(prior.changes).payloadHash !== payloadHash) {
          throw new ConflictException('Referensi transfer sudah dipakai.');
        }
        return { id: prior.resourceId };
      }
      await assertPeriodOpen(tx, businessId, date);
      const accounts = await tx.openingBalance.findMany({ where: { businessId, id: { in: [sourceId, targetId] } } });
      const from = accounts.find(a => a.id === sourceId), to = accounts.find(a => a.id === targetId);
      if (!from || !to) throw new NotFoundException('Rekening tidak ditemukan.');
      await assertOutsideDrawer(tx, businessId, sourceId, targetId);
      if (from.currencyCode !== to.currencyCode || accounts.some(a => jakartaDay(a.date) > jakartaDay(date))) {
        throw new BadRequestException('Mata uang harus sama dan tanggal tidak boleh sebelum saldo awal.');
      }
      const currencyCode = from.currencyCode;
      if (from.kind === 'cash' && !pair) {
        const { currencyMinorUnit } = await catalogCurrency(tx, businessId, currencyCode);
        const { counterBalances: cashChecks, versions } = await checkCashDeltas(tx, businessId,
          { code: currencyCode, minorUnit: currencyMinorUnit }, new Map([[sourceId, -BigInt(amount + fee)]]), true, undefined, date);
        const sourceVersion = digest([businessId, payloadHash, versions]);
        if (preview) return { sourceVersion, cashChecks };
        if (dto.sourceVersion !== undefined && dto.sourceVersion !== sourceVersion) {
          throw new ConflictException('Saldo kas berubah. Tinjau kembali transfer.');
        }
      } else if (preview || dto.sourceVersion !== undefined) {
        throw new BadRequestException('Pilih sumber kas untuk memeriksa saldo.');
      }
      let selected: Suggestion | undefined;
      if (pair) {
        const { suggestions } = await options(tx, businessId, currencyCode);
        selected = suggestions.find(s => s.outgoingId === outgoingId && s.incomingId === incomingId && s.existingId === existingId &&
          s.sourceId === sourceId && s.targetId === targetId && s.date === dto.date && s.amount === amount && s.fee === fee);
        // Legacy requests were only reviewed for a single WIB day.
        if (!selected || (pairVersion !== undefined ? selected.pairVersion !== pairVersion :
          selected.outgoingDate !== dto.date || selected.incomingDate !== dto.date)) {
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
        action: existingId ? 'match' : 'create', changes: JSON.stringify({ payloadHash, sourceId, targetId, amount, fee,
          outgoingId, incomingId, date: dto.date, outgoingDate: selected?.outgoingDate, incomingDate: selected?.incomingDate }) } });
      return { id };
    }, { timeout: 30000 });
  }
}
