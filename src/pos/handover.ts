import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { documentAmount } from '../payments/payment-receipt';
import { digest } from '../payments/bank-match';
import { assertRegisterAccount } from '../payments/cash-account';
import { assertPosActor } from './pos-actor';
import { readShift } from './shift';

export function varianceNote(value: unknown) {
  const reason = typeof value === 'string' && value.trim();
  if (!reason || reason.length > 500) throw new BadRequestException('Isi alasan selisih, maksimal 500 karakter.');
  return reason;
}

// Only compare physical counts for the same drawer. A cash account's book
// balance may include non-POS entries and is never a handover count.
export async function previousShift(tx: Prisma.TransactionClient, businessId: string,
  currency: { code: string; minorUnit: number }, drawerAccountId: string) {
  if (typeof drawerAccountId !== 'string' || !drawerAccountId.trim()) throw new BadRequestException('Pilih kas laci.');
  const { code, minorUnit } = currency;
  const account = await assertRegisterAccount(tx, businessId, code, new Date(), drawerAccountId);
  if (account?.kind !== 'cash' || !await tx.openingBalance.count({ where: { id: drawerAccountId, currencyMinorUnit: minorUnit } })) {
    throw new BadRequestException('Pilih akun kas yang sesuai dengan mata uang sesi.');
  }
  if (await tx.pOSSession.count({ where: { businessId, drawerAccountId, closedAt: null } })) {
    throw new ConflictException('Kas ini masih digunakan di sesi lain.');
  }
  const prior = await tx.pOSSession.findFirst({
    where: { businessId, drawerAccountId, currencyCode: code, currencyMinorUnit: minorUnit, closedAt: { not: null }, closingCash: { not: null } },
    orderBy: [{ closedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, closingCash: true, closedAt: true },
  });
  if (!prior?.closedAt || prior.closingCash == null) return null;

  // Date-only ledger entries can predate their recording. Require both the
  // recording time and the WIB business day to fall in this handover window.
  const now = new Date();
  const scope = { businessId, currencyCode: code,
    date: { gte: jakartaDateRange(jakartaDay(prior.closedAt)).gte, lt: jakartaDateRange(jakartaDay(now)).lt },
    createdAt: { gt: prior.closedAt, lte: now } };
  const [transfers, expenses] = await Promise.all([
    tx.internalTransfer.findMany({
      // The active drawer already counted its own movement. Only the opposite
      // drawer needs the linked transfer when it opens again.
      where: { ...scope, cancelledAt: null, OR: [{ sourceId: drawerAccountId }, { targetId: drawerAccountId }],
        AND: { OR: [{ drawerMovement: null }, { drawerMovement: {
          businessId, counterAccountId: drawerAccountId, cancelledAt: null,
        } }] } },
      select: { id: true, date: true, sourceId: true, targetId: true, amount: true, fee: true, revision: true,
        drawerMovement: { select: { id: true } } },
      orderBy: { id: 'asc' },
    }),
    tx.expense.findMany({
      where: { ...scope, drawerMovement: null, cashAccountId: drawerAccountId, transferFee: null, posFee: null },
      select: { id: true, date: true, createdAt: true, updatedAt: true, amount: true }, orderBy: { id: 'asc' },
    }),
  ]);
  const base = { ...prior, closingCash: documentAmount(prior.closingCash) };
  if (!transfers.length && !expenses.length) return { base, snapshot: null };
  let expected = prior.closingCash;
  const entries: { kind: 'in' | 'out' | 'expense'; amount: number | string; date: string; interDrawer?: boolean }[] = [];
  function add(kind: 'in' | 'out' | 'expense', amount: bigint, date: Date, interDrawer = false) {
    expected += kind === 'in' ? amount : -amount;
    entries.push({ kind, amount: documentAmount(amount), date: jakartaDateKey(date), ...(interDrawer && { interDrawer }) });
  }
  for (const row of transfers) {
    const debit = row.sourceId === drawerAccountId;
    add(debit ? 'out' : 'in', row.amount, row.date, !!row.drawerMovement);
    if (debit && row.fee) add('expense', row.fee, row.date);
  }
  for (const row of expenses) add('expense', row.amount, row.date);
  const handoverVersion = digest([businessId, drawerAccountId, base,
    transfers.map(t => [t.id, t.revision, t.date, t.sourceId, t.targetId, String(t.amount), String(t.fee)]),
    expenses.map(e => [e.id, e.updatedAt, e.date, String(e.amount)])]);
  return { base, snapshot: { handoverVersion, handoverEntries: entries.sort((a, b) => a.date.localeCompare(b.date)),
    expectedOpeningCash: documentAmount(expected) } };
}

export type ReviewInput = { requestId: string; reason: string; expectedVersion: string };

export async function reviewDifference(tx: Prisma.TransactionClient, businessId: string, sessionId: string,
  actorId: string, dto: ReviewInput) {
  await assertPosActor(tx, businessId, actorId, []);
  const reason = varianceNote(dto?.reason);
  if (!isUUID(dto.requestId, '4') || typeof dto.expectedVersion !== 'string') {
    throw new BadRequestException('Periksa referensi peninjauan sif.');
  }
  const shift = await readShift(tx, businessId, sessionId);
  const id = 'pos-shift-review:' + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = digest([actorId, sessionId, dto.expectedVersion, reason]);
  const prior = await tx.auditLog.findUnique({ where: { id } });
  if (prior) {
    if (prior.businessId !== businessId || prior.userId !== actorId || JSON.parse(prior.changes || '{}').payloadHash !== payloadHash) {
      throw new ConflictException('Referensi peninjauan sudah digunakan.');
    }
    return shift;
  }
  if (!shift.needsReview || dto.expectedVersion !== shift.shiftVersion) {
    throw new ConflictException('Status atau saldo sif berubah. Periksa kembali riwayat sif.');
  }
  // A review is an annotation, including for older shifts. It never rewrites
  // an archive or posts a balancing entry to a closed period.
  const { email } = await tx.user.findUniqueOrThrow({ where: { id: actorId }, select: { email: true } });
  const reviewedAt = new Date();
  await tx.pOSSession.update({ where: { id: sessionId, businessId }, data: {
    reviewVersion: shift.shiftVersion, reviewReason: reason, reviewedAt, reviewerName: email,
  } });
  await tx.auditLog.create({ data: {
    id, businessId, userId: actorId, resource: 'pos-shift-review', resourceId: sessionId, action: 'resolve',
    changes: JSON.stringify({ payloadHash, actorName: email, reason, reviewedAt, version: shift.shiftVersion,
      currencyCode: shift.currencyCode, currencyMinorUnit: shift.currencyMinorUnit,
      previousCash: shift.previousCash, openingCash: shift.openingCash, openingDifference: shift.openingDifference,
      expectedCash: shift.expectedCash, closingCash: shift.closingCash, difference: shift.difference }),
  } });
  return readShift(tx, businessId, sessionId);
}
