import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { documentAmount } from '../payments/payment-receipt';
import { digest } from '../payments/bank-match';
import { assertRegisterAccount } from '../payments/cash-account';
import { assertPosActor } from './pos-actor';
import { readShift } from './shift';
import { cashEvents, firstShiftEvents } from './cash-events';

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

  const base = { ...prior, closingCash: documentAmount(prior.closingCash) };
  const { entries, delta, version, countedAt } = await cashEvents(tx, businessId, currency, drawerAccountId,
    prior.closedAt, new Date(), prior.closingCash);
  if (!entries.length) return { base, snapshot: null, countedAt };
  const handoverVersion = digest([businessId, drawerAccountId, base, version]);
  return { base, countedAt, snapshot: { handoverVersion, handoverEntries: entries,
    expectedOpeningCash: documentAmount(prior.closingCash + delta) } };
}

export async function openingReference(tx: Prisma.TransactionClient, businessId: string,
  currency: { code: string; minorUnit: number }, drawerAccountId: string) {
  const previous = await previousShift(tx, businessId, currency, drawerAccountId);
  if (previous) return {
    previousSessionId: previous.base.id, previousCash: BigInt(previous.base.closingCash),
    snapshot: previous.snapshot, preview: { ...previous.base, ...previous.snapshot },
  };
  const events = await firstShiftEvents(tx, businessId, currency, drawerAccountId);
  if (!events) return null;
  const { count, entries, delta, version } = events;
  const openingCount = { id: count.id, countedAt: count.createdAt.toISOString(), amount: documentAmount(count.after) };
  const snapshot = {
    openingCount, handoverEntries: entries, expectedOpeningCash: documentAmount(count.after + delta),
    handoverVersion: digest([businessId, drawerAccountId, openingCount, version]),
  };
  return { previousSessionId: null, previousCash: count.after, snapshot, preview: snapshot };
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
      openingCount: shift.openingCount, expectedOpeningCash: shift.expectedOpeningCash,
      previousCash: shift.previousCash, openingCash: shift.openingCash, openingDifference: shift.openingDifference,
      expectedCash: shift.expectedCash, closingCash: shift.closingCash, difference: shift.difference }),
  } });
  return readShift(tx, businessId, sessionId);
}
