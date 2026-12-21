import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { jakartaDay } from '../common/jakarta-calendar';

// Manual transfers and expenses cannot update the shift's expected count.
// While a cash account is in use, the physical movement goes through POS.
export async function assertOutsideDrawer(
  tx: Prisma.TransactionClient, businessId: string, ...ids: (string | null | undefined)[]
) {
  const accounts = ids.filter((id): id is string => !!id);
  if (accounts.length && await tx.pOSSession.findFirst({
    where: { businessId, drawerAccountId: { in: accounts }, closedAt: null }, select: { id: true },
  })) throw new ConflictException('Kas ini sedang dipakai sebagai laci. Gunakan menu kasir atau tutup sif terlebih dahulu.');
}

export async function assertCashAccount(
  tx: Prisma.TransactionClient, businessId: string, currencyCode: string, date: Date, id?: string | null,
) {
  const account = await assertRegisterAccount(tx, businessId, currencyCode, date, id);
  if (account) await assertOutsideDrawer(tx, businessId, account.id);
  return account;
}

// The register checks the active session before posting to its assigned drawer.
export async function assertRegisterAccount(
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
