import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { POSDrawerMovement } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { digest } from '../payments/bank-match';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { catalogCurrency } from '../reports/report-currency';
import { assertPosActor } from './pos-actor';
import { counterCash } from './drawer-balance';
import { changeDrawer, ConfirmDrawerChange, drawerAccounts, DrawerChange, drawerHistory } from './drawer-change';
import { shiftView, shiftInclude } from './shift';

export type DrawerInput = {
  requestId: string;
  expectedVersion: string;
  sourceVersion?: string;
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
    counterAccountId, counterName, transferId, expenseId, createdAt, revision: row.revision, cancelledAt: row.cancelledAt };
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
      const changes = await drawerHistory(tx, businessId, session.movements);
      return session.movements.map(row => {
        const history = changes.get(row.id);
        return { ...movementView(row), ...(history && { original: history[history.length - 1].before }),
          ...(history && role === 'owner' && { history }) };
      });
    });
  }

  save({ businessId, userId }: CurrentUserData, sessionId: string, body: DrawerInput, preview = false) {
    const { requestId, kind, amount, reason, counterAccountId } = validate(body);
    const payloadHash = digest([sessionId, userId, kind, amount, reason, counterAccountId]);
    return this.db.$transaction(async tx => {
      const role = await assertPosActor(tx, businessId, userId, ['supervisor']);
      const session = await tx.pOSSession.findFirst({
        where: { id: sessionId, businessId, cashierId: userId },
        include: shiftInclude(businessId),
      });
      if (!session) throw new NotFoundException('Sif tidak ditemukan.');
      // A retry may arrive after counting the drawer or closing the period.
      const prior = await tx.pOSDrawerMovement.findUnique({ where: { businessId_requestId: { businessId, requestId } } });
      if (prior) {
        if (preview) throw new ConflictException('Periksa mutasi yang sudah tersimpan.');
        if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah dipakai untuk mutasi laci lain.');
        if (!prior.revision) return movementView(prior);
        // The original request describes the posting before the owner's
        // corrections, even if the linked expense was subsequently removed.
        const created = await tx.auditLog.findFirst({ where: { businessId, userId,
          resource: 'pos-drawer', action: 'create', resourceId: prior.id }, select: { changes: true } });
        if (!created?.changes) throw new ConflictException('Periksa riwayat mutasi laci.');
        const original = JSON.parse(created.changes);
        return movementView({ ...prior, amount: BigInt(original.amount), reason: original.reason,
          counterAccountId: original.counterAccountId, counterName: original.counterName, expenseId: original.expenseId,
          revision: 0, cancelledAt: null });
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
      const other = await drawerAccounts(tx, businessId, currencyCode, date, drawerAccountId, kind, counterAccountId);
      if (kind === 'in' && other?.kind === 'cash') {
        const { counterBalances, versions } = await counterCash(tx, businessId,
          { code: currencyCode, minorUnit: currencyMinorUnit }, kind, null, { counterAccountId, amount }, role === 'owner');
        const sourceVersion = digest([businessId, payloadHash, versions]);
        if (preview) return { sourceVersion, ...(role === 'owner' && { counterBalances }) };
        if (body.sourceVersion !== undefined && body.sourceVersion !== sourceVersion) {
          throw new ConflictException('Saldo kas asal berubah. Tinjau kembali pergerakan.');
        }
      } else if (preview || body.sourceVersion !== undefined) {
        throw new BadRequestException('Pilih kas asal untuk uang masuk.');
      }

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

  preview(user: CurrentUserData, sessionId: string, id: string, body: DrawerChange) {
    return this.db.$transaction(tx => changeDrawer(tx, user, sessionId, id, body));
  }

  change(user: CurrentUserData, sessionId: string, id: string, body: ConfirmDrawerChange) {
    return this.db.$transaction(tx => changeDrawer(tx, user, sessionId, id, body, body));
  }
}
