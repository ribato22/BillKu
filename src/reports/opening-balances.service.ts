import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import { createHash } from 'node:crypto';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { cashBook } from './cash-book';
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
  @IsIn(['payment', 'expense']) kind!: 'payment' | 'expense';
  @IsString() @MaxLength(128) id!: string;
  @IsString() @MaxLength(128) cashAccountId!: string;
}

type Tx = Prisma.TransactionClient;
export async function assertOwner(tx: Tx, { businessId, userId }: CurrentUserData) {
  const owner = await tx.business.findFirst({ where: { id: businessId, userId }, select: { user: { select: { email: true } } } });
  if (!owner) throw new ForbiddenException('Hanya pemilik usaha yang dapat mengelola saldo awal.');
  return owner.user.email;
}
const resource = 'opening-balance';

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
        if (original.kind !== kind || original.accountKey !== accountKey || jakartaDay(date) > jakartaDay(original.date)) {
          const attached = await tx.openingBalance.count({ where: { id: original.id, OR: [
            { payments: { some: {} } }, { expenses: { some: {} } }, { sent: { some: {} } }, { received: { some: {} } },
          ] } });
          const imports = original.kind === 'bank' && await tx.bankStatementEntry.count({
            where: { businessId, currencyCode, accountKey: original.accountKey } });
          if (attached || imports) throw new ConflictException('Rekening sudah dipakai. Pertahankan nama, jenis dan tanggal awalnya.');
        }
        const updated = await tx.openingBalance.updateMany({ where: { id: original.id, businessId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } } });
        if (updated.count !== 1) throw new ConflictException('Muat ulang saldo awal yang sudah berubah.');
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
      const currencyCode = account.currencyCode;
      const start = jakartaDateRange(jakartaDay(account.date)).gte;
      const date = { gte: start, lt: jakartaDateRange(jakartaDay(new Date())).lt };
      const row = kind === 'payment'
        ? await tx.payment.findFirst({ where: { id, date, currencyCode, cashAccountId: null,
          invoice: { businessId, currencyCode, customer: { businessId } }, balanceUse: null, bankEntry: null, bankAllocation: null } })
        : await tx.expense.findFirst({ where: { id, date, currencyCode, cashAccountId: null, businessId } });
      if (!row || (kind === 'expense' && await tx.bankStatementEntry.count({ where: { businessId, recordKind: 'expense', recordId: id } }))) {
        throw new ConflictException('Periksa tanggal efektif, mata uang dan rekening transaksi. Muat ulang buku kas.');
      }
      await assertPeriodOpen(tx, businessId, row.date);
      const args = { where: { id, cashAccountId: null }, data: { cashAccountId } };
      const updated = kind === 'payment' ? await tx.payment.updateMany(args) : await tx.expense.updateMany(args);
      if (!updated.count) throw new ConflictException('Transaksi sudah memiliki rekening.');
      await tx.auditLog.create({ data: { id: key, businessId, userId, action: 'assign', resource: 'cash-account',
        resourceId: id, changes } });
      return { id };
    });
  }

  async list(user: CurrentUserData, code?: string) {
    const { businessId } = user;
    const now = new Date();
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const sheet = await this.reports.getBalanceSheet(businessId, code, jakartaDateKey(now), tx);
      const book = await cashBook(tx, businessId, sheet, jakartaDateRange(jakartaDay(now)).lt);
      const changes = await tx.auditLog.findMany({ where: { businessId, resource, resourceId: { in: book.accounts.map(a => a.id) } },
        select: { resourceId: true, createdAt: true, changes: true } });
      return { ...book, accounts: book.accounts.map(a => {
        const history = changes.filter(c => c.resourceId === a.id).map(c => {
          const { version, actorName, reason, account, kind, date, amount } = JSON.parse(c.changes!);
          return { version, actorName, reason, account, kind, date, amount, createdAt: c.createdAt };
        }).sort((left, right) => right.version - left.version);
        return { ...a, history };
      }) };
    }, { timeout: 30000 });
  }
}
