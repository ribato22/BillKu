import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { POSDrawerMovement } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { digest } from '../payments/bank-match';
import { assertRegisterAccount, assertOutsideDrawer } from '../payments/cash-account';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { catalogCurrency } from '../reports/report-currency';
import { assertPosActor } from './pos-actor';
import { shiftView, tenderFields } from './shift';

export type DrawerInput = {
  requestId: string;
  expectedVersion: string;
  kind: 'in' | 'out' | 'deposit' | 'expense';
  amount: number;
  reason: string;
  counterAccountId?: string | null;
};

function validate(body: DrawerInput) {
  if (!isUUID(body?.requestId, '4') || typeof body.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedVersion) ||
      !['in', 'out', 'deposit', 'expense'].includes(body.kind) || !Number.isSafeInteger(body.amount) || body.amount < 1 ||
      typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 500) {
    throw new BadRequestException('Periksa jenis, nominal, dan alasan mutasi laci.');
  }
  const counterAccountId = body.counterAccountId ?? null;
  if (body.kind === 'expense' ? counterAccountId !== null :
      typeof counterAccountId !== 'string' || !counterAccountId.trim() || counterAccountId.length > 128) {
    throw new BadRequestException('Periksa kas atau rekening pasangan mutasi laci.');
  }
  return { requestId: body.requestId.toLowerCase(), kind: body.kind, amount: body.amount,
    reason: body.reason.trim(), counterAccountId };
}

function movementView(row: POSDrawerMovement) {
  const { id, sessionId, actorName, requestId, kind, reason, counterAccountId, counterName, transferId, expenseId, createdAt } = row;
  return { id, sessionId, actorName, requestId, kind, amount: documentAmount(row.amount), reason,
    counterAccountId, counterName, transferId, expenseId, createdAt };
}

@Injectable()
export class DrawerService {
  constructor(private readonly db: PrismaService) {}

  accounts({ businessId, userId }: CurrentUserData, code?: string) {
    if (code !== undefined && (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code))) {
      throw new BadRequestException('Pilih mata uang rekening.');
    }
    return this.db.$transaction(async tx => {
      await assertPosActor(tx, businessId, userId, ['cashier', 'supervisor']);
      const { currencyCode } = await catalogCurrency(tx, businessId, code);
      const { lt } = jakartaDateRange(jakartaDay(new Date()));
      const rows = await tx.openingBalance.findMany({
        where: { businessId, currencyCode, kind: { in: ['cash', 'bank'] }, date: { lt },
          drawerSessions: { none: { closedAt: null, cashierId: { not: userId } } } },
        select: { id: true, account: true, kind: true, currencyCode: true, date: true },
        orderBy: [{ kind: 'asc' }, { accountKey: 'asc' }],
      });
      return rows.map(row => ({ ...row, date: jakartaDateKey(row.date) }));
    });
  }

  list({ businessId, userId }: CurrentUserData, sessionId: string) {
    return this.db.$transaction(async tx => {
      const role = await assertPosActor(tx, businessId, userId, ['cashier', 'supervisor']);
      const session = await tx.pOSSession.findFirst({
        where: { businessId, id: sessionId, ...(role !== 'owner' && { cashierId: userId }) },
        select: { movements: { where: { businessId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      });
      if (!session) throw new NotFoundException('Sif tidak ditemukan.');
      return session.movements.map(movementView);
    });
  }

  save({ businessId, userId }: CurrentUserData, sessionId: string, body: DrawerInput) {
    const { requestId, kind, amount, reason, counterAccountId } = validate(body);
    const payloadHash = digest([sessionId, userId, kind, amount, reason, counterAccountId]);
    return this.db.$transaction(async tx => {
      await assertPosActor(tx, businessId, userId, ['supervisor']);
      const session = await tx.pOSSession.findFirst({
        where: { id: sessionId, businessId, cashierId: userId },
        include: {
          transactions: { where: { businessId }, select: tenderFields },
          refunds: { where: { businessId, paymentMethod: 'cash', cancelledAt: null }, select: { total: true } },
          movements: { where: { businessId }, select: { id: true, kind: true, amount: true } },
        },
      });
      if (!session) throw new NotFoundException('Sif tidak ditemukan.');
      // A retry may arrive after counting the drawer or closing the period.
      const prior = await tx.pOSDrawerMovement.findUnique({ where: { businessId_requestId: { businessId, requestId } } });
      if (prior) {
        if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah dipakai untuk mutasi laci lain.');
        return movementView(prior);
      }
      const { currencyCode, currencyMinorUnit, drawerAccountId } = session;
      if (session.closedAt || !drawerAccountId) throw new ConflictException('Buka sif dengan akun kas laci terlebih dahulu.');
      if (!currencyCode || currencyMinorUnit === null ||
          !await tx.currency.findFirst({ where: { code: currencyCode, minorUnit: currencyMinorUnit }, select: { code: true } })) {
        throw new ConflictException('Tutup sif lama dan buka sif baru untuk memastikan mata uang laci.');
      }
      const view = shiftView(session, session.transactions, session.refunds, session.movements);
      if (body.expectedVersion !== view.shiftVersion) throw new ConflictException('Saldo laci berubah. Periksa kembali rekap sif.');
      if (kind !== 'in' && BigInt(view.expectedCash) < BigInt(amount)) {
        throw new ConflictException('Uang tunai di laci tidak cukup untuk mutasi ini.');
      }

      const date = new Date();
      await assertPeriodOpen(tx, businessId, date);
      const drawer = await assertRegisterAccount(tx, businessId, currencyCode, date, drawerAccountId);
      if (drawer?.kind !== 'cash') throw new BadRequestException('Gunakan akun kas untuk laci.');
      const other = await assertRegisterAccount(tx, businessId, currencyCode, date, counterAccountId);
      if (other && (other.id === drawerAccountId || !['cash', 'bank'].includes(other.kind) ||
          (kind === 'deposit' && other.kind !== 'bank') || (kind === 'out' && other.kind !== 'cash'))) {
        throw new BadRequestException('Pilih kas lain untuk uang keluar atau rekening bank untuk setoran.');
      }
      await assertOutsideDrawer(tx, businessId, other?.id);

      // The opening count never creates a posting. Each subsequent movement has
      // exactly one source in the books, committed together with its drawer row.
      const posting = { businessId, currencyCode, amount, date };
      const linked = other ? {
        transferId: (await tx.internalTransfer.create({ data: { ...posting, actorId: userId,
          requestId: 'drawer:' + requestId, payloadHash, sourceId: kind === 'in' ? other.id : drawerAccountId,
          targetId: kind === 'in' ? drawerAccountId : other.id }, select: { id: true } })).id,
      } : {
        expenseId: (await tx.expense.create({ data: { ...posting, cashAccountId: drawerAccountId,
          categoryType: 'operational', description: reason }, select: { id: true } })).id,
      };
      const actor = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
      const movement = await tx.pOSDrawerMovement.create({ data: {
        businessId, sessionId, actorId: userId, actorName: actor.email, requestId, payloadHash, kind, amount, reason,
        createdAt: date, counterAccountId, counterName: other?.account, ...linked,
      } });
      const result = movementView(movement);
      await tx.auditLog.create({ data: {
        businessId, userId, action: 'create', resource: 'pos-drawer', resourceId: movement.id,
        changes: JSON.stringify({ ...result, currencyCode, drawerAccountId }),
      } });
      return result;
    });
  }
}
