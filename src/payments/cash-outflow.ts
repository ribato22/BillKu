import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { cashAvailable } from '../pos/drawer-balance';
import { catalogCurrency, currencyScale } from '../reports/report-currency';
import { documentAmount } from './payment-receipt';

type Tx = Prisma.TransactionClient;

// Balance details are only exposed through the owner-only preview. Transactions
// made by staff must still be checked without revealing the drawer balance.
export async function cashSource(tx: Tx, businessId: string, id: string) {
  const account = await tx.openingBalance.findFirst({ where: { id, businessId },
    select: { kind: true, currencyCode: true } });
  if (!account) throw new NotFoundException('Rekening tidak ditemukan.');
  if (account.kind !== 'cash') return { kind: 'bank' as const };
  const { currencyCode, currencyMinorUnit } = await catalogCurrency(tx, businessId, account.currencyCode);
  const { balance } = await cashAvailable(tx, businessId, { code: currencyCode, minorUnit: currencyMinorUnit }, id);
  return { kind: 'cash' as const, currencyCode, currencyMinorUnit, available: documentAmount(balance) };
}

function insufficient(): never {
  throw new ConflictException({ code: 'INSUFFICIENT_SOURCE_CASH',
    message: 'Saldo kas tidak cukup. Periksa nominal, rekening, atau hitungan kas fisik di Buku Kas.' });
}

// Always call inside the posting transaction, after the idempotency check.
export async function checkCashOutflow(tx: Tx, businessId: string, id: string | null | undefined,
  amount: bigint, digits?: number) {
  if (!id || amount <= 0n) return;
  const source = await cashSource(tx, businessId, id);
  if (source.kind !== 'cash') return;
  const unit = digits ?? source.currencyMinorUnit;
  const precision = Math.max(unit, source.currencyMinorUnit);
  const debit = amount * currencyScale(unit, precision);
  const scale = currencyScale(source.currencyMinorUnit, precision);
  if (debit % scale !== 0n) throw new ConflictException('Periksa ketelitian nominal kas.');
  if (debit > BigInt(source.available) * scale) insufficient();
}

// Reassignments and dated corrections can change which side of the most
// recent physical count a posting falls on. Check the actual change, including
// any related postings, while the transaction can still roll back.
export async function guardCashRevision(tx: Tx, businessId: string, id: string | null | undefined) {
  const before = id && await cashSource(tx, businessId, id);
  return async () => {
    if (!id || !before || before.kind !== 'cash') return;
    const after = await cashSource(tx, businessId, id);
    if (after.kind === 'cash' && BigInt(after.available) < 0n && BigInt(after.available) < BigInt(before.available)) {
      insufficient();
    }
  };
}
