import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { jakartaDateKey } from './jakarta-calendar';

export function isPeriodClosed(closedThrough: string | null, date: Date) {
  return !!closedThrough && jakartaDateKey(date).slice(0, 7) <= closedThrough;
}

// Check the accounting dates on the same transaction as the write. Replays
// of an already committed request must return before this check.
export async function assertPeriodOpen(
  tx: Prisma.TransactionClient, businessId: string, ...dates: (Date | null | undefined)[]
): Promise<void> {
  const { closedThrough } = await tx.business.findUniqueOrThrow({
    where: { id: businessId }, select: { closedThrough: true },
  });
  if (!closedThrough) return;
  for (const date of dates) {
    if (date && isPeriodClosed(closedThrough, date)) {
      const month = jakartaDateKey(date).slice(0, 7);
      throw new ConflictException(
        `Periode ${month} WIB sudah ditutup. Gunakan tanggal setelah ${closedThrough} atau minta pemilik membuka kembali periode tersebut.`,
      );
    }
  }
}
