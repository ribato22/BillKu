import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// Old receipts did not record a currency. Never infer one from today's
// business settings or include an unscaled amount in a cash balance.
export function posScope(businessId: string, currencyCode: string, createdAt?: Prisma.DateTimeFilter): Prisma.POSTransactionWhereInput {
  return { businessId, session: { businessId }, voidedAt: null, currencyCode, currencyMinorUnit: { not: null }, createdAt };
}

export function legacyPosScope(businessId: string, createdAt?: Prisma.DateTimeFilter): Prisma.POSTransactionWhereInput {
  return { businessId, session: { businessId }, voidedAt: null, createdAt, OR: [{ currencyCode: null }, { currencyMinorUnit: null }] };
}

// A valid return keeps the precision of its source. Filter the date of the
// refund only, so a return after month end never changes the issued receipt.
export function posReturnScope(businessId: string, currencyCode: string, createdAt?: Prisma.DateTimeFilter): Prisma.POSReturnWhereInput {
  return { businessId, currencyCode, createdAt, cancelledAt: null, transaction: posScope(businessId, currencyCode) };
}

export async function catalogCurrency(db: Prisma.TransactionClient, businessId: string, requested?: string) {
  const [business, currencies] = await Promise.all([
    db.business.findUniqueOrThrow({ where: { id: businessId }, select: { defaultCurrencyCode: true } }),
    db.currency.findMany({ select: { code: true, minorUnit: true }, orderBy: { code: 'asc' } }),
  ]);
  const code = (requested ?? business.defaultCurrencyCode).toUpperCase();
  const currency = currencies.find(row => row.code === code);
  if (!currency) throw new BadRequestException('Mata uang laporan tidak dikenal.');
  return {
    currencyCode: code, currencyMinorUnit: currency.minorUnit,
    availableCurrencies: currencies.map(row => row.code), defaultCurrencyCode: business.defaultCurrencyCode,
  };
}

// Convert minor units only when aggregating. Historical documents keep their
// issued amounts and precision, including when a currency gains or loses digits.
export function currencyScale(from: number, to: number) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > 20) {
    throw new BadRequestException('Periksa jumlah desimal mata uang dokumen.');
  }
  return 10n ** BigInt(to - from);
}

export async function reportCurrency(db: Prisma.TransactionClient, businessId: string, requested?: string) {
  const scope = await catalogCurrency(db, businessId, requested);
  const where = { businessId, currencyCode: scope.currencyCode };
  const [sales, purchases, openings, pos] = await Promise.all([
    db.invoice.aggregate({ where: { ...where, customer: { businessId } }, _max: { currencyMinorUnit: true } }),
    db.purchaseOrder.aggregate({ where, _max: { currencyMinorUnit: true } }),
    db.openingBalance.aggregate({ where, _max: { currencyMinorUnit: true } }),
    db.pOSTransaction.aggregate({ where: posScope(businessId, scope.currencyCode), _max: { currencyMinorUnit: true } }),
  ]);
  const currencyMinorUnit = Math.max(scope.currencyMinorUnit,
    sales._max.currencyMinorUnit ?? 0, purchases._max.currencyMinorUnit ?? 0, openings._max.currencyMinorUnit ?? 0,
    pos._max.currencyMinorUnit ?? 0);
  return { ...scope, catalogMinorUnit: scope.currencyMinorUnit, currencyMinorUnit };
}
