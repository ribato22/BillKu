import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export async function catalogCurrency(db: PrismaService, businessId: string, requested?: string) {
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

export async function reportCurrency(db: PrismaService, businessId: string, requested?: string) {
  const scope = await catalogCurrency(db, businessId, requested);
  const where = { businessId, currencyCode: scope.currencyCode };
  const [sales, purchases] = await Promise.all([
    db.invoice.aggregate({ where: { ...where, customer: { businessId } }, _max: { currencyMinorUnit: true } }),
    db.purchaseOrder.aggregate({ where, _max: { currencyMinorUnit: true } }),
  ]);
  const currencyMinorUnit = Math.max(scope.currencyMinorUnit,
    sales._max.currencyMinorUnit ?? 0, purchases._max.currencyMinorUnit ?? 0);
  return { ...scope, catalogMinorUnit: scope.currencyMinorUnit, currencyMinorUnit };
}
