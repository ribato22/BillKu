import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export async function reportCurrency(db: PrismaService, businessId: string, requested?: string) {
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
