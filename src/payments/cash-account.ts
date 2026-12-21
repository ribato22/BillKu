import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { jakartaDay } from '../common/jakarta-calendar';

export async function assertCashAccount(
  tx: Prisma.TransactionClient, businessId: string, currencyCode: string, date: Date, id?: string | null,
) {
  if (id == null) return null;
  const account = await tx.openingBalance.findFirst({
    where: { id, businessId, currencyCode }, select: { id: true, account: true, kind: true, date: true },
  });
  if (!account || !Number.isFinite(date.getTime()) || jakartaDay(date) < jakartaDay(account.date)) {
    throw new BadRequestException('Pilih kas atau rekening yang berlaku pada tanggal dan mata uang transaksi ini.');
  }
  return account;
}
