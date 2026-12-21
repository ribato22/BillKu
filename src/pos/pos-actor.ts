import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type RegisterRole = 'supervisor' | 'cashier';

export async function assertPosActor(tx: Prisma.TransactionClient, businessId: string, userId: string,
  allowed: RegisterRole[] = ['supervisor', 'cashier']): Promise<'owner' | RegisterRole> {
  const business = await tx.business.findUnique({ where: { id: businessId }, select: { userId: true } });
  if (business && business.userId === userId) return 'owner';
  const member = await tx.businessMember.findFirst({
    where: { userId, businessId, acceptedAt: { not: null }, role: { in: allowed } }, select: { role: true },
  });
  if (member?.role === 'cashier' || member?.role === 'supervisor') return member.role;
  throw new ForbiddenException('Akses kasir tidak aktif.');
}
