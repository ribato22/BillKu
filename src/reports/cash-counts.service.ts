import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { digest } from '../payments/bank-match';
import { documentAmount } from '../payments/payment-receipt';
import { cashSource } from '../payments/cash-outflow';
import { cashAvailable } from '../pos/drawer-balance';
import { PrismaService } from '../prisma/prisma.service';
import { assertOwner, OpeningBalancesService } from './opening-balances.service';
import { currencyScale } from './report-currency';

export class CountInput {
  @IsIn(['count', 'correct', 'cancel']) action!: 'count' | 'correct' | 'cancel';
  @IsOptional() @Transform(({ obj }) => obj.actual) @IsInt() @Min(0) actual?: number;
  @IsOptional() @IsString() @MaxLength(128) priorId?: string;
}
export class ConfirmCount extends CountInput {
  @IsUUID('4') requestId!: string;
  @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @IsString() @MaxLength(500) reason!: string;
}
type Tx = Prisma.TransactionClient;
const stale = () => new ConflictException('Saldo, hitungan atau sif berubah. Periksa kembali kas fisik.');

@Injectable()
export class CashCountsService {
  constructor(private readonly db: PrismaService, private readonly openings: OpeningBalancesService) {}

  available(user: CurrentUserData, id: string) {
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      return cashSource(tx, user.businessId, id);
    }, { timeout: 30000 });
  }

  private async position(tx: Tx, businessId: string, id: string, now: Date) {
    const account = await tx.openingBalance.findFirst({ where: { id, businessId } });
    if (!account) throw new NotFoundException('Akun kas tidak ditemukan.');
    if (account.kind !== 'cash') throw new BadRequestException('Pilih akun kas.');
    const { currencyCode } = account;
    const books = await this.openings.books(tx, businessId, currencyCode);
    const ledger = books.accounts.find(a => a.id === id)?.book;
    const digits = books.catalogMinorUnit;
    const scale = currencyScale(digits, books.currencyMinorUnit);
    if (!ledger || BigInt(ledger.balance) % scale !== 0n) {
      throw new ConflictException('Periksa tanggal dan ketelitian nominal Buku Kas.');
    }
    const book = BigInt(ledger.balance) / scale;
    const physical = await cashAvailable(tx, businessId, { code: currencyCode, minorUnit: digits }, id);
    const rows = await tx.cashCount.findMany({ where: { businessId, accountId: id, currencyCode },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const lastShift = await tx.pOSSession.findFirst({ where: { businessId, drawerAccountId: id, currencyCode,
      currencyMinorUnit: digits, closedAt: { not: null }, closingCash: { not: null } },
      orderBy: [{ closedAt: 'desc' }, { id: 'desc' }], select: { closingCash: true, closedAt: true } });
    const { closedThrough, closingRevision } = await tx.business.findUniqueOrThrow({ where: { id: businessId },
      select: { closedThrough: true, closingRevision: true } });
    const latest = rows[0];
    // Never reverse through a newer count, a later shift or a period boundary.
    const canChange = !!latest && latest.action !== 'cancel' && latest.currencyMinorUnit === digits &&
      !isPeriodClosed(closedThrough, latest.createdAt) && jakartaDateKey(latest.createdAt).slice(0, 7) === jakartaDateKey(now).slice(0, 7) &&
      (!lastShift?.closedAt || lastShift.closedAt < latest.createdAt) && book === latest.after && physical.balance === latest.after;
    const view = { id, account: account.account, currencyCode, currencyMinorUnit: digits,
      book: documentAmount(book), expected: documentAmount(physical.balance), canChange,
      lastShift: lastShift && { closedAt: lastShift.closedAt, closingCash: documentAmount(lastShift.closingCash!) },
      history: rows.map(row => ({ id: row.id, action: row.action, actual: documentAmount(row.after),
        before: documentAmount(row.before), after: documentAmount(row.after), delta: documentAmount(row.delta),
        reason: row.reason, actorName: row.actorName, createdAt: row.createdAt })) };
    const version = digest([businessId, id, account.version, latest?.id, closingRevision, jakartaDateKey(now), digits,
      view.book, view.expected, physical.version, ledger.entries.map(e => [e.id, e.kind, e.amount, e.date])]);
    return { view, latest, version, book, expected: physical.balance };
  }

  get(user: CurrentUserData, id: string) {
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      return (await this.position(tx, user.businessId, id, new Date())).view;
    }, { timeout: 30000 });
  }

  status(user: CurrentUserData, accountId: string, key: string) {
    return this.db.$transaction(async tx => {
      await assertOwner(tx, user);
      const record = await tx.cashCount.findFirst({ where: { businessId: user.businessId, requestId: key.toLowerCase() },
        select: { accountId: true } });
      if (record && record.accountId !== accountId) throw stale();
      return { status: record ? 'saved' : 'missing' };
    });
  }

  review(user: CurrentUserData, id: string, input: CountInput, confirmation?: ConfirmCount) {
    const { businessId, userId } = user;
    const { action, actual, priorId } = input;
    const reason = confirmation?.reason.trim();
    if ((action === 'count' ? priorId !== undefined : !priorId) ||
        (action === 'cancel' ? actual !== undefined : !Number.isSafeInteger(actual) || actual! < 0) ||
        (confirmation && !reason)) throw new BadRequestException('Periksa jumlah uang, referensi dan alasan hitungan.');
    const requestId = confirmation?.requestId.toLowerCase();
    const payloadHash = digest([userId, id, action, actual, priorId, reason, confirmation?.reviewVersion]);
    return this.db.$transaction(async tx => {
      const actorName = await assertOwner(tx, user);
      if (requestId) {
        const prior = await tx.cashCount.findUnique({ where: { businessId_requestId: { businessId, requestId } } });
        if (prior) {
          if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi hitungan sudah dipakai.');
          return { id: prior.id };
        }
      }
      const now = new Date();
      await assertPeriodOpen(tx, businessId, now);
      const { view, version, book, expected, latest } = await this.position(tx, businessId, id, now);
      if (priorId && (!view.canChange || latest.id !== priorId)) throw stale();
      const originalBook = priorId ? latest.originalBook : book;
      const originalExpected = priorId ? latest.originalExpected : expected;
      const after = action === 'cancel' ? originalBook : BigInt(actual!);
      const physicalAfter = action === 'cancel' ? originalExpected : after;
      if (action === 'correct' && after === book) throw new BadRequestException('Jumlah hitungan belum berubah.');
      const delta = after - book;
      const physicalDelta = physicalAfter - expected;
      if (physicalAfter < 0n || [delta, physicalDelta, after, book, expected].some(n => BigInt.asIntN(64, n) !== n)) {
        throw new ConflictException('Periksa saldo kas sebelum menyesuaikan hitungan.');
      }
      const reviewVersion = digest([version, action, actual, priorId, String(delta), String(physicalDelta)]);
      if (!confirmation || !requestId) return { ...view, after: documentAmount(after),
        expectedAfter: documentAmount(physicalAfter), delta: documentAmount(delta), reviewVersion };
      if (reviewVersion !== confirmation.reviewVersion) throw stale();
      const saved = await tx.cashCount.create({ data: { businessId, accountId: id, requestId, payloadHash, action, priorId,
        currencyCode: view.currencyCode, currencyMinorUnit: view.currencyMinorUnit, originalBook, originalExpected,
        before: book, after, delta, physicalDelta, actorName, reason: reason!, createdAt: now }, select: { id: true } });
      await tx.auditLog.create({ data: { businessId, userId, resource: 'cash-count', action, resourceId: saved.id, createdAt: now,
        changes: JSON.stringify({ accountId: id, requestId, priorId, before: view.book, expected: view.expected,
          after: documentAmount(after), delta: documentAmount(delta), actorName, reason }) } });
      return saved;
    }, { timeout: 30000 });
  }
}
