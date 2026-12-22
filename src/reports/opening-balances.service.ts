import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import { IntersectionType } from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { digest } from '../payments/bank-match';
import { assertOutsideDrawer } from '../payments/cash-account';
import { guardCashRevision } from '../payments/cash-outflow';
import { documentAmount } from '../payments/payment-receipt';
import { accountKinds, type AccountKind, cashBook } from './cash-book';
import { PrismaService } from '../prisma/prisma.service';
import { catalogCurrency } from './report-currency';
import { ReportsService } from './reports.service';

export class OpeningInput {
  @IsUUID() requestId!: string;
  @IsIn(['cash', 'bank']) kind!: 'cash' | 'bank';
  @Transform(({ obj }) => obj.account) @IsString() @MaxLength(80) account!: string;
  @IsString() @Matches(/^[A-Z]{3}$/) currencyCode!: string;
  @IsString() @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/) date!: string;
  @Transform(({ obj }) => obj.amount) @IsInt() @Min(0) amount!: number;
  @IsOptional() @IsString() @MaxLength(128) id?: string;
  @Transform(({ obj }) => obj.expectedVersion) @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
  @Transform(({ obj }) => obj.reason) @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class AssignInput {
  @IsUUID() requestId!: string;
  @IsIn(accountKinds) kind!: AccountKind;
  @IsString() @MaxLength(128) id!: string;
  @IsString() @MaxLength(128) cashAccountId!: string;
}

export class AccountTarget {
  @IsIn(accountKinds) kind!: AccountKind;
  @IsString() @MaxLength(128) id!: string;
  @IsString() @MaxLength(128) sourceId!: string;
  @IsString() @MaxLength(128) cashAccountId!: string;
}

export class ReviewConfirmation {
  @IsUUID() requestId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @Transform(({ obj }) => obj.reason) @IsString() @MaxLength(500) reason!: string;
}

export class CorrectInput extends IntersectionType(AccountTarget, ReviewConfirmation) {}

type Tx = Prisma.TransactionClient;
export async function assertOwner(tx: Tx, { businessId, userId }: CurrentUserData) {
  const owner = await tx.business.findFirst({ where: { id: businessId, userId }, select: { user: { select: { email: true } } } });
  if (!owner) throw new ForbiddenException('Hanya pemilik usaha yang dapat mengelola saldo awal.');
  return owner.user.email;
}
const resource = 'opening-balance';

// Only an eligible source posting from the owner's book can be reassigned.
// Correction rows follow their source, preserving dates and original amounts.
function movePosting(tx: Tx, kind: AccountKind, id: string, from: string | null, cashAccountId: string) {
  const args = { where: { id, cashAccountId: from }, data: { cashAccountId } };
  switch (kind) {
    case 'payment': return tx.payment.updateMany(args);
    case 'pos': return tx.pOSTransaction.updateMany(args);
    case 'posRefund': return tx.pOSReturn.updateMany(args);
    case 'expense': return tx.expense.updateMany(args);
    case 'saleRefund': return tx.salesReturn.updateMany(args);
    case 'balanceRefund': return tx.customerBalanceUse.updateMany(args);
    case 'supplierPayment':
    case 'supplierRefund': return tx.supplierPayment.updateMany(args);
    case 'legacyPurchase': return tx.purchaseOrder.updateMany({ where: { id, legacyCashAccountId: from },
      data: { legacyCashAccountId: cashAccountId } });
  }
}

@Injectable()
export class OpeningBalancesService {
  constructor(private db: PrismaService, private reports: ReportsService) {}

  async save(user: CurrentUserData, input: OpeningInput) {
    const { businessId, userId } = user;
    const { id, currencyCode, kind, amount, expectedVersion } = input;
    const date = new Date(input.date);
    const account = input.account?.trim();
    const reason = input.reason?.trim();
    if (!account || /[\u0000-\u001f]/.test(account) || !Number.isSafeInteger(amount) || amount < 0 ||
        !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input.date ||
        input.date > jakartaDateKey(new Date()) || (id !== undefined
          ? !id?.trim() || !Number.isSafeInteger(expectedVersion) || expectedVersion! < 1 || !reason
          : expectedVersion !== undefined)) {
      throw new BadRequestException('Periksa rekening, nominal, tanggal efektif dan alasan koreksi.');
    }
    const accountKey = account.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
    const auditId = 'opening:' + businessId + ':' + input.requestId.toLowerCase();
    const signature = createHash('sha256').update(JSON.stringify([id, expectedVersion, kind, account, currencyCode, input.date, amount, reason])).digest('hex');
    return this.db.$transaction(async tx => {
      const actorName = await assertOwner(tx, user);
      const past = await tx.auditLog.findFirst({ where: { id: auditId, businessId, resource } });
      if (past) {
        if (!past.changes || JSON.parse(past.changes).signature !== signature) throw new ConflictException('Referensi saldo awal sudah dipakai.');
        return { id: past.resourceId };
      }
      const currency = await catalogCurrency(tx, businessId, currencyCode);
      const original = id ? await tx.openingBalance.findFirst({ where: { id, businessId, currencyCode } }) : null;
      if (id && !original) throw new NotFoundException('Saldo awal tidak ditemukan.');
      if (original && original.version !== expectedVersion) throw new ConflictException('Saldo sudah berubah. Muat ulang sebelum mengoreksi.');
      await assertPeriodOpen(tx, businessId, original?.date, date);
      const existing = await tx.openingBalance.findFirst({ where: { businessId, currencyCode, accountKey, kind } });
      if (existing && existing.id !== id) throw new ConflictException('Rekening ini sudah memiliki saldo awal untuk mata uang tersebut.');
      const data = { account, accountKey, kind, amount, date };
      let recordId: string;
      if (original) {
        await assertOutsideDrawer(tx, businessId, original.id);
        if (original.kind !== kind || original.accountKey !== accountKey || jakartaDay(date) > jakartaDay(original.date)) {
          const attached = await tx.openingBalance.count({ where: { id: original.id, OR: [
            { physicalCounts: { some: {} } },
            { drawerSessions: { some: {} } }, { posTransactions: { some: {} } }, { posReturns: { some: {} } },
            { supplierPayments: { some: {} } }, { salesReturns: { some: {} } }, { customerRefunds: { some: {} } },
            { legacyPurchases: { some: {} } }, { payments: { some: {} } }, { expenses: { some: {} } }, { sent: { some: {} } }, { received: { some: {} } },
          ] } });
          const imports = original.kind === 'bank' && await tx.bankStatementEntry.count({
            where: { businessId, currencyCode, accountKey: original.accountKey } });
          if (attached || imports) throw new ConflictException('Rekening sudah dipakai. Pertahankan nama, jenis dan tanggal awalnya.');
        }
        const verifyCash = original.kind === 'cash' && kind === 'cash' &&
          (BigInt(amount) < original.amount || jakartaDay(date) < jakartaDay(original.date))
          ? await guardCashRevision(tx, businessId, original.id) : null;
        const updated = await tx.openingBalance.updateMany({ where: { id: original.id, businessId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } } });
        if (updated.count !== 1) throw new ConflictException('Muat ulang saldo awal yang sudah berubah.');
        await verifyCash?.();
        recordId = original.id;
      } else {
        recordId = (await tx.openingBalance.create({ data: {
          ...data, businessId, currencyCode, currencyMinorUnit: currency.currencyMinorUnit,
        } })).id;
      }
      await tx.auditLog.create({ data: { id: auditId, businessId, userId, resource, resourceId: recordId,
        action: original ? 'correct' : 'create', changes: JSON.stringify({ actorName, reason: reason || null,
          account, kind, currencyCode, date: input.date, amount, version: (original?.version ?? 0) + 1, signature }) } });
      return { id: recordId };
    });
  }

  accounts(businessId: string, currencyCode: string) {
    if (typeof currencyCode !== 'string' || !/^[A-Z]{3}$/.test(currencyCode)) {
      throw new BadRequestException('Pilih mata uang rekening.');
    }
    return this.db.openingBalance.findMany({ where: { businessId, currencyCode },
      orderBy: [{ kind: 'asc' }, { accountKey: 'asc' }],
      select: { id: true, account: true, kind: true, date: true, currencyCode: true },
    }).then(rows => rows.map(row => ({ ...row, date: jakartaDateKey(row.date) })));
  }

  async books(tx: Tx, businessId: string, code?: string) {
    const now = new Date();
    const sheet = await this.reports.getBalanceSheet(businessId, code, jakartaDateKey(now), tx);
    return cashBook(tx, businessId, sheet, jakartaDateRange(jakartaDay(now)).lt);
  }

  async assign(user: CurrentUserData, input: AssignInput) {
    const { businessId, userId } = user;
    const { kind, id, cashAccountId } = input;
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const key = 'account:' + businessId + ':' + input.requestId.toLowerCase();
      const changes = JSON.stringify({ kind, id, cashAccountId });
      const prior = await tx.auditLog.findUnique({ where: { id: key } });
      if (prior) {
        if (prior.businessId !== businessId || prior.changes !== changes) throw new ConflictException('Referensi sudah dipakai.');
        return { id };
      }
      const account = await tx.openingBalance.findFirst({ where: { businessId, id: cashAccountId } });
      if (!account) throw new NotFoundException('Rekening tidak ditemukan.');
      await assertOutsideDrawer(tx, businessId, cashAccountId);
      const book = await this.books(tx, businessId, account.currencyCode);
      const row = book.unassigned.entries.find(r => r.kind === kind && r.id === id && r.assignable);
      if (!row || row.date < jakartaDateKey(account.date)) {
        throw new ConflictException('Periksa tanggal efektif, mata uang dan rekening transaksi. Muat ulang buku kas.');
      }
      await assertPeriodOpen(tx, businessId, new Date(row.date));
      const verify = await guardCashRevision(tx, businessId, cashAccountId);
      const updated = await movePosting(tx, kind, id, null, cashAccountId);
      if (!updated.count) throw new ConflictException('Transaksi sudah memiliki rekening.');
      await verify();
      await tx.auditLog.create({ data: { id: key, businessId, userId, action: 'assign', resource: 'cash-account',
        resourceId: id, changes } });
      return { id };
    });
  }

  async correct(user: CurrentUserData, input: AccountTarget, confirm?: ReviewConfirmation) {
    const { businessId, userId } = user;
    const { kind, id, sourceId, cashAccountId } = input;
    const reason = confirm?.reason.trim();
    if (!id || !sourceId || !cashAccountId || sourceId === cashAccountId || (confirm && !reason)) {
      throw new BadRequestException('Pilih rekening berbeda dan isi alasan koreksi.');
    }
    return this.db.$transaction(async tx => {
      const actorName = await assertOwner(tx, user);
      const auditId = confirm && 'move:' + businessId + ':' + confirm.requestId.toLowerCase();
      const payloadHash = digest([kind, id, sourceId, cashAccountId, reason, confirm?.reviewVersion]);
      if (auditId) {
        const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
        if (prior) {
          if (prior.businessId !== businessId || !prior.changes || JSON.parse(prior.changes).payloadHash !== payloadHash) {
            throw new ConflictException('Referensi koreksi sudah dipakai.');
          }
          return { id };
        }
      }
      const account = await tx.openingBalance.findFirst({ where: { businessId, id: sourceId } });
      if (!account) throw new NotFoundException('Rekening asal tidak ditemukan.');
      await assertOutsideDrawer(tx, businessId, sourceId, cashAccountId);
      const { accounts, currencyCode, currencyMinorUnit } = await this.books(tx, businessId, account.currencyCode);
      const from = accounts.find(a => a.id === sourceId), to = accounts.find(a => a.id === cashAccountId);
      if (!from || !to) throw new NotFoundException('Pilih rekening usaha dengan mata uang yang sama.');
      const row = from.book.entries.find(r => r.kind === kind && r.id === id && r.correctable);
      if (!row) throw new ConflictException('Periksa rekening asal dan lepaskan pencocokan bank sebelum mengoreksi.');
      const affected = from.book.entries.filter(r => r.group === row.group);
      if (affected.some(r => r.date < to.date)) throw new BadRequestException('Transaksi mendahului saldo awal rekening tujuan.');
      await assertPeriodOpen(tx, businessId, ...affected.map(r => new Date(r.date)));
      const delta = BigInt(row.net);
      const change = (a: typeof from, diff: bigint) => ({ id: a.id, account: a.account, before: a.book.balance,
        after: documentAmount(BigInt(a.book.balance) + diff) });
      const preview = { label: row.label, date: row.date, amount: row.net, currencyCode, currencyMinorUnit,
        source: change(from, -delta), target: change(to, delta) };
      const sequence = await tx.auditLog.count({ where: { businessId, resource: 'cash-account', resourceId: id, action: 'correct' } });
      const reviewVersion = digest([businessId, kind, id, preview, affected, from.version, to.version, sequence]);
      if (!confirm || !auditId) return { ...preview, reviewVersion };
      if (confirm.reviewVersion !== reviewVersion) throw new ConflictException('Saldo atau transaksi berubah. Tinjau ulang koreksi.');
      // A payment and its corrections may straddle a physical count. The
      // book's net direction cannot tell which drawer loses cash after it.
      const verifySource = await guardCashRevision(tx, businessId, sourceId);
      const verifyTarget = await guardCashRevision(tx, businessId, cashAccountId);
      const updated = await movePosting(tx, kind, id, sourceId, cashAccountId);
      if (updated.count !== 1) throw new ConflictException('Rekening transaksi sudah berubah.');
      await verifySource();
      await verifyTarget();
      await tx.auditLog.create({ data: { id: auditId, businessId, userId, action: 'correct', resource: 'cash-account',
        resourceId: id, changes: JSON.stringify({ ...preview, kind, actorName, reason, payloadHash, sequence: sequence + 1 }) } });
      return { id };
    }, { timeout: 30000 });
  }

  async list(user: CurrentUserData, code?: string) {
    const { businessId } = user;
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const book = await this.books(tx, businessId, code);
      const changes = await tx.auditLog.findMany({ where: { businessId, resource, resourceId: { in: book.accounts.map(a => a.id) } },
        select: { resourceId: true, createdAt: true, changes: true } });
      const moves = await tx.auditLog.findMany({ where: { businessId, resource: 'cash-account', action: 'correct' },
        select: { resourceId: true, createdAt: true, changes: true }, orderBy: { createdAt: 'desc' } });
      const corrections = moves.flatMap(event => {
        const { kind, source, target, actorName, reason, amount, label, currencyCode, currencyMinorUnit } = JSON.parse(event.changes!);
        return currencyCode === book.currencyCode ? [{ id: event.resourceId, kind, source: source.account, target: target.account,
          actorName, reason, amount, label, currencyCode, currencyMinorUnit, createdAt: event.createdAt }] : [];
      });
      return { ...book, corrections, accounts: book.accounts.map(a => {
        const history = changes.filter(c => c.resourceId === a.id).map(c => {
          const { version, actorName, reason, account, kind, date, amount } = JSON.parse(c.changes!);
          return { version, actorName, reason, account, kind, date, amount, createdAt: c.createdAt };
        }).sort((left, right) => right.version - left.version);
        return { ...a, history };
      }) };
    }, { timeout: 30000 });
  }
}
