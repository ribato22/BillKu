import { UnauthorizedException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isCurrentSession, JwtPayload } from './session-token';

const businessFields = { id: true, name: true, defaultCurrencyCode: true } as const;
export const sessionFields = {
  id: true, email: true, sessionVersion: true,
  business: { select: businessFields },
  memberships: { where: { acceptedAt: { not: null }, role: { in: [UserRole.admin, UserRole.staff, UserRole.cashier, UserRole.supervisor] } },
    orderBy: { createdAt: 'asc' as const }, select: { id: true, role: true, business: { select: businessFields } } },
};

type Business = { id: string; name: string; defaultCurrencyCode: string };
type UserBusinesses = {
  business: Business | null;
  memberships: { id: string; role: UserRole; business: Business }[];
};

export function activeBusinesses(user: UserBusinesses) {
  const memberships = user.memberships.filter(member => member.business.id !== user.business?.id)
    .map(member => ({ business: member.business, role: member.role, membershipId: member.id }));
  return user.business
    ? [{ business: user.business, role: UserRole.owner, membershipId: undefined }, ...memberships]
    : memberships;
}

export async function validateBusinessSession(prisma: PrismaService, payload: JwtPayload, purpose: 'access' | 'refresh') {
  if (typeof payload.sub !== 'string' || typeof payload.businessId !== 'string') throw new UnauthorizedException();
  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { id: true, email: true, sessionVersion: true, business: { select: { id: true } },
      memberships: { where: { businessId: payload.businessId, acceptedAt: { not: null }, role: { in: ['admin', 'staff', 'cashier', 'supervisor'] } },
        select: { id: true, role: true, businessId: true } } },
  });
  const owned = user?.business?.id === payload.businessId;
  const member = user?.memberships[0];
  if (!user || (!owned && (!member || member.id !== payload.membershipId)) ||
      !isCurrentSession(payload, purpose, owned ? user.business!.id : member!.businessId, user.sessionVersion)) {
    throw new UnauthorizedException('Session no longer active');
  }
  return { userId: user.id, email: user.email, businessId: payload.businessId,
    role: owned ? UserRole.owner : member!.role, membershipId: owned ? undefined : member!.id, sessionVersion: user.sessionVersion };
}
