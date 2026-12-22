import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';
import { cashEvents } from './cash-events';
import { previousShift } from './handover';

type Tx = Prisma.TransactionClient;
type Leg = { counterAccountId: string | null; amount: number };
type Currency = { code: string; minorUnit: number };

// A counted drawer starts from the actual closing count. Until the first
// count, use the same attributed postings and precision as Buku Kas.
async function cashAvailable(tx: Tx, businessId: string, currency: Currency, id: string) {
  const prior = await previousShift(tx, businessId, currency, id);
  if (prior) return {
    balance: BigInt(prior.snapshot?.expectedOpeningCash ?? prior.base.closingCash),
    version: [prior.base, prior.snapshot?.handoverVersion], closedAt: prior.base.closedAt,
  };
  const opening = await tx.openingBalance.findFirstOrThrow({ where: { businessId, id },
    select: { amount: true, date: true, version: true } });
  const events = await cashEvents(tx, businessId, currency, id, opening.date, new Date(), true);
  return { balance: opening.amount + events.delta, version: [opening.version, String(opening.amount), opening.date, events.version],
    closedAt: null };
}

export async function counterCash(tx: Tx, businessId: string, currency: Currency, kind: string,
  before: Leg | null, after: Leg | null, owner: boolean, postingDate?: Date) {
  // Undo and replace on the same account as a single delta. A cancellation
  // of an outgoing transfer also consumes funds from its former destination.
  const deltas = new Map<string, bigint>();
  const direction = kind === 'in' ? -1n : 1n;
  function add(leg: Leg | null, sign: bigint) {
    const id = leg?.counterAccountId;
    if (id) deltas.set(id, (deltas.get(id) ?? 0n) + sign * BigInt(leg.amount));
  }
  add(before, -direction);
  add(after, direction);
  const counterBalances = [];
  const versions = [];
  for (const [id, delta] of deltas) {
    const cash = await tx.openingBalance.findFirst({ where: { businessId, id, kind: 'cash', currencyCode: currency.code },
      select: { account: true } });
    if (!cash) continue;
    const { balance, version, closedAt } = await cashAvailable(tx, businessId, currency, id);
    versions.push([id, version]);
    // Never apply a historical revision a second time after a physical recount.
    const change = postingDate && closedAt && postingDate <= closedAt ? 0n : delta;
    const remaining = balance + change;
    if (change < 0n && remaining < 0n) throw new ConflictException({
      code: 'INSUFFICIENT_SOURCE_CASH', message: 'Saldo kas asal tidak cukup.',
      ...(owner && { available: documentAmount(balance), required: documentAmount(-change), shortage: documentAmount(-remaining) }),
    });
    if (owner) counterBalances.push({ id, account: cash.account, before: documentAmount(balance), after: documentAmount(remaining) });
  }
  return { counterBalances, versions };
}
