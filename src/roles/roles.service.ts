import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { accountsWithEmail } from '../auth/account-email';

const memberFields = {
  id: true, businessId: true, role: true, invitedBy: true, createdAt: true, updatedAt: true, acceptedAt: true,
  userId: true, user: { select: { id: true, email: true } },
} as const;

@Injectable()
export class RolesService {
  constructor(private prisma: PrismaService) {}

  async listMembers(businessId: string) {
    const members = await this.prisma.businessMember.findMany({
      where: { businessId }, select: memberFields, orderBy: { createdAt: 'asc' },
    });
    return members.map(member => ({ ...member, status: member.acceptedAt || member.role === 'owner' ? 'active' : 'pending' }));
  }

  async inviteMember(businessId: string, email: string, role: UserRole, invitedBy: string) {
    if (!['admin', 'staff', 'cashier', 'supervisor'].includes(role)) throw new BadRequestException('Peran undangan tidak valid');
    const secret = randomBytes(32).toString('hex');
    const inviteTokenHash = createHash('sha256').update(secret).digest('hex');
    const inviteExpiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const member = await this.prisma.$transaction(async tx => {
      const business = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { userId: true } });
      const owner = business.userId === invitedBy;
      if (!owner) {
        const admin = await tx.businessMember.findFirst({ where: { businessId, userId: invitedBy, role: 'admin', acceptedAt: { not: null } } });
        if (!admin || role !== 'staff') throw new ForbiddenException('Admin hanya bisa mengundang staf');
      }
      const accounts = await accountsWithEmail(tx, email);
      if (accounts.length > 1) throw new BadRequestException('Alamat email ini tercatat lebih dari sekali');
      const user = accounts[0] ?? await tx.user.create({ data: {
        email: email.trim().toLowerCase(), passwordHash: 'pending-invitation', needsInvitePassword: true,
      } });
      const prior = await tx.businessMember.findUnique({ where: { businessId_userId: { businessId, userId: user.id } } });
      if (user.id === business.userId || prior?.acceptedAt) throw new BadRequestException('User sudah menjadi anggota tim');
      if (!owner && prior && prior.role !== 'staff') throw new ForbiddenException('Hanya pemilik dapat mengubah undangan ini');
      const changes = { role, invitedBy, inviteTokenHash, inviteExpiresAt };
      return tx.businessMember.upsert({
        where: { businessId_userId: { businessId, userId: user.id } },
        create: { businessId, userId: user.id, ...changes }, update: changes, select: memberFields,
      });
    });
    return { ...member, status: 'pending', invitePath: '/accept-invite#token=' + secret, expiresAt: inviteExpiresAt };
  }

  async updateMemberRole(memberId: string, businessId: string, role: UserRole) {
    if (!['admin', 'staff', 'cashier', 'supervisor'].includes(role)) throw new BadRequestException('Peran anggota tidak valid');
    return this.prisma.$transaction(async tx => {
      await this.requireEditable(tx, memberId, businessId);
      return tx.businessMember.update({ where: { id: memberId }, data: { role }, select: memberFields });
    });
  }

  async removeMember(memberId: string, businessId: string) {
    return this.prisma.$transaction(async tx => {
      await this.requireEditable(tx, memberId, businessId);
      await tx.businessMember.delete({ where: { id: memberId } });
    });
  }

  private async requireEditable(tx: Prisma.TransactionClient, memberId: string, businessId: string) {
    const member = await tx.businessMember.findFirst({
      where: { id: memberId, businessId }, select: { userId: true, business: { select: { userId: true } } },
    });
    if (!member) throw new NotFoundException('Anggota tidak ditemukan');
    if (member.userId === member.business.userId) throw new ForbiddenException('Pemilik usaha tidak bisa diubah');
  }

  async getMemberRole(businessId: string, userId: string): Promise<UserRole | null> {
    const business = await this.prisma.business.findUnique({ where: { id: businessId }, select: { userId: true } });
    if (business?.userId === userId) return 'owner';
    const member = await this.prisma.businessMember.findFirst({
      where: { businessId, userId, acceptedAt: { not: null }, role: { in: ['admin', 'staff', 'cashier', 'supervisor'] } }, select: { role: true },
    });
    return member?.role ?? null;
  }
}
