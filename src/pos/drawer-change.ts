import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { POSDrawerMovement, Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { assertPeriodOpen } from '../common/period-lock';
import { digest } from '../payments/bank-match';
import { requireUnmatched } from '../payments/bank-record-lock';
import { assertOutsideDrawer, assertRegisterAccount } from '../payments/cash-account';
import { documentAmount } from '../payments/payment-receipt';
import { readShift } from './shift';
import { counterCash } from './drawer-balance';

type Tx = Prisma.TransactionClient;
export type DrawerChange = {
  action: 'correct' | 'cancel'; revision: number;
  amount?: number; counterAccountId?: string | null; description?: string;
};
export type ConfirmDrawerChange = DrawerChange & { reason: string; requestId: string; reviewVersion: string };
const resource = 'pos-drawer';
const invalid = () => new BadRequestException('Periksa nominal, rekening dan keterangan mutasi laci.');
const stale = () => new ConflictException('Mutasi, saldo atau status sif berubah. Tinjau ulang sebelum menyimpan.');
const mismatch = () => new ConflictException('Catatan Buku Kas tidak sesuai dengan mutasi laci. Periksa kembali.');

function terms(body: DrawerChange, confirmed: boolean) {
  const fields = ['action', 'revision', ...(confirmed ? ['requestId', 'reviewVersion', 'reason'] : []),
    ...(body?.action === 'correct' ? ['amount', 'counterAccountId', 'description'] : [])];
  if (!body || !['correct', 'cancel'].includes(body.action) || !Number.isSafeInteger(body.revision) || body.revision < 0 ||
      Object.keys(body).some(key => !fields.includes(key))) throw invalid();
  if (body.action === 'cancel') return null;
  const { amount, description, counterAccountId = null } = body;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 ||
      typeof description !== 'string' || !description.trim() || description.length > 500 ||
      (counterAccountId !== null && (typeof counterAccountId !== 'string' || !counterAccountId.trim() ||
        counterAccountId.length > 128))) throw invalid();
  return { amount, description: description.trim(), counterAccountId };
}

// Use the movement's original posting date and direction for all revisions.
export async function drawerAccounts(tx: Tx, businessId: string, currencyCode: string, date: Date,
  drawerAccountId: string, kind: string, counterAccountId: string | null) {
  const drawer = await assertRegisterAccount(tx, businessId, currencyCode, date, drawerAccountId);
  if (drawer?.kind !== 'cash') throw new BadRequestException('Gunakan akun kas untuk laci.');
  if (!['in', 'out', 'expense', 'deposit'].includes(kind) ||
      (kind === 'expense') !== (counterAccountId === null)) throw invalid();
  const other = await assertRegisterAccount(tx, businessId, currencyCode, date, counterAccountId);
  if (other && (other.id === drawerAccountId || !['cash', 'bank'].includes(other.kind) ||
      (kind === 'deposit' && other.kind !== 'bank') || (kind === 'out' && other.kind !== 'cash'))) {
    throw new BadRequestException('Pilih kas lain untuk uang keluar atau rekening bank untuk setoran.');
  }
  await assertOutsideDrawer(tx, businessId, other?.id);
  return other;
}

function legs(kind: string, drawerId: string, counter: string, amount: number) {
  return { sourceId: kind === 'in' ? counter : drawerId, targetId: kind === 'in' ? drawerId : counter, amount, fee: 0 };
}

async function checkPosting(tx: Tx, row: POSDrawerMovement, drawerId: string, currencyCode: string) {
  const { businessId, amount, createdAt: date, transferId, expenseId, counterAccountId, kind, revision } = row;
  if (kind === 'expense') {
    if (!expenseId || transferId || counterAccountId || !await tx.expense.findFirst({
      where: { businessId, id: expenseId, amount, date, currencyCode, cashAccountId: drawerId,
        categoryType: 'operational', description: row.reason, posFee: null, transferFee: null, createRequest: null },
      select: { id: true },
    })) throw mismatch();
    await requireUnmatched(tx, businessId, 'expense', expenseId);
  } else {
    if (!transferId || expenseId || !counterAccountId || !await tx.internalTransfer.findFirst({
      where: { businessId, id: transferId, revision, currencyCode, date, cancelledAt: null, feeExpenseId: null,
        ...legs(kind, drawerId, counterAccountId, Number(amount)), amount },
      select: { id: true },
    })) throw mismatch();
    if (await tx.bankStatementEntry.findFirst({ where: { businessId, recordId: transferId,
      recordKind: { in: ['internalIn', 'internalOut'] } }, select: { id: true } })) {
      throw new ConflictException('Lepaskan pencocokan di Rekonsiliasi bank sebelum mengubah mutasi laci.');
    }
  }
}

async function previewChange(tx: Tx, row: POSDrawerMovement, edit: ReturnType<typeof terms>, closure: number) {
  const { id, businessId, sessionId, createdAt, kind, revision, counterAccountId, counterName } = row;
  const view = await readShift(tx, businessId, sessionId);
  const { currencyCode, currencyMinorUnit, drawerAccountId } = view;
  if (!currencyCode || currencyMinorUnit === null || !drawerAccountId ||
      !await tx.currency.findFirst({ where: { code: currencyCode, minorUnit: currencyMinorUnit }, select: { code: true } })) {
    throw stale();
  }
  await assertPeriodOpen(tx, businessId, createdAt);
  if (view.closedAt) await assertOutsideDrawer(tx, businessId, drawerAccountId);
  await assertOutsideDrawer(tx, businessId, counterAccountId);
  await checkPosting(tx, row, drawerAccountId, currencyCode);
  const other = edit && await drawerAccounts(tx, businessId, currencyCode, createdAt, drawerAccountId, kind, edit.counterAccountId);
  const before = { amount: Number(row.amount), description: row.reason, counterAccountId, counterName };
  const after = edit && { ...edit, counterName: other?.account ?? null };
  if (after && after.amount === before.amount && after.description === before.description &&
      after.counterAccountId === before.counterAccountId) throw new BadRequestException('Belum ada perubahan pada mutasi.');

  const expected = BigInt(view.expectedCash) + (kind === 'in' ? 1n : -1n) * (BigInt(after?.amount ?? 0) - row.amount);
  if (expected < 0n) throw new ConflictException('Perubahan membuat saldo laci negatif. Periksa mutasi lainnya.');
  const { counterBalances, versions } = await counterCash(tx, businessId, { code: currencyCode, minorUnit: currencyMinorUnit },
    kind, before, after, true, createdAt);
  const preview = { id, action: edit ? 'correct' : 'cancel', before, after,
    ...(counterBalances.length && { counterBalances }),
    expectedBefore: view.expectedCash, expectedAfter: documentAmount(expected), differenceBefore: view.difference,
    differenceAfter: view.closingCash === null ? null : documentAmount(BigInt(view.closingCash) - expected) };
  const reviewVersion = digest([businessId, sessionId, closure, revision, createdAt, kind, currencyCode, currencyMinorUnit,
    drawerAccountId, view.shiftVersion, view.closedAt, row.expenseId, row.transferId, preview, ...versions]);
  return { result: { ...preview, reviewVersion }, drawerAccountId };
}

type Reviewed = Awaited<ReturnType<typeof previewChange>>;

async function apply(tx: Tx, row: POSDrawerMovement, { result, drawerAccountId }: Reviewed,
  userId: string, actorName: string, reason: string, now: Date) {
  const { businessId, transferId, expenseId, revision, kind, counterAccountId } = row;
  const { before, after, action } = result;
  const next = { revision: { increment: 1 }, ...(after ? {
    amount: after.amount, reason: after.description, counterAccountId: after.counterAccountId, counterName: after.counterName,
  } : { cancelledAt: now, expenseId: null }) };
  const written = await tx.pOSDrawerMovement.updateMany({
    where: { id: row.id, businessId, revision, cancelledAt: null }, data: next,
  });
  if (!written.count) throw stale();

  if (expenseId) {
    // Release the FK before removing the cancelled expense, keeping both
    // the original posting and each change in the audit trail.
    if (after) await tx.expense.update({ where: { businessId, id: expenseId },
      data: { amount: after.amount, description: after.description } });
    else await tx.expense.delete({ where: { businessId, id: expenseId } });
  } else if (transferId && counterAccountId) {
    const replacement = after && legs(kind, drawerAccountId, after.counterAccountId!, after.amount);
    const updated = await tx.internalTransfer.updateMany({
      where: { id: transferId, businessId, revision, cancelledAt: null },
      data: { ...(replacement ?? { cancelledAt: now }), revision: { increment: 1 } },
    });
    if (!updated.count) throw stale();
    await tx.auditLog.create({ data: { businessId, userId, action, resource: 'internal-transfer', resourceId: transferId,
      createdAt: now, changes: JSON.stringify({ actorName, reason, revision: revision + 1, movementId: row.id,
        before: legs(kind, drawerAccountId, counterAccountId, before.amount), after: replacement }) } });
  }
}

export async function changeDrawer(tx: Tx, { businessId, userId }: CurrentUserData, sessionId: string, id: string,
  body: DrawerChange, confirm?: ConfirmDrawerChange) {
  const owner = await tx.business.findFirst({ where: { id: businessId, userId },
    select: { closingRevision: true, user: { select: { email: true } } } });
  if (!owner) throw new ForbiddenException('Hanya pemilik usaha yang dapat mengubah mutasi laci.');
  const edit = terms(body, !!confirm);
  const { action, revision } = body;
  if (confirm && (!isUUID(confirm.requestId, '4') || typeof confirm.reason !== 'string' || !confirm.reason.trim() ||
      confirm.reason.length > 500 || typeof confirm.reviewVersion !== 'string' || !/^[a-f0-9]{64}$/.test(confirm.reviewVersion))) {
    throw new BadRequestException('Isi alasan dan tinjau perubahan sebelum menyimpan.');
  }
  const requestId = confirm?.requestId.toLowerCase();
  const reason = confirm?.reason.trim();
  const eventId = 'pos-drawer-change:' + businessId + ':' + requestId;
  const payloadHash = digest([userId, sessionId, id, revision, action, edit, reason, confirm?.reviewVersion]);
  if (confirm) {
    const prior = await tx.auditLog.findUnique({ where: { id: eventId } });
    if (prior) {
      const changes = prior.changes && JSON.parse(prior.changes);
      if (prior.businessId !== businessId || prior.resourceId !== id || prior.resource !== resource || changes?.payloadHash !== payloadHash) {
        throw new ConflictException('Referensi perubahan sudah dipakai.');
      }
      return changes.result as Reviewed['result'];
    }
  }
  const row = await tx.pOSDrawerMovement.findFirst({ where: { id, businessId, sessionId } });
  if (!row) throw new NotFoundException('Mutasi laci tidak ditemukan.');
  if (row.cancelledAt || row.revision !== revision) throw stale();
  const reviewed = await previewChange(tx, row, edit, owner.closingRevision);
  if (!confirm) return reviewed.result;
  if (confirm.reviewVersion !== reviewed.result.reviewVersion) throw stale();

  const actorName = owner.user.email, now = new Date();
  await apply(tx, row, reviewed, userId, actorName, reason!, now);
  await tx.auditLog.create({ data: { id: eventId, businessId, userId, resource, resourceId: id, action, createdAt: now,
    changes: JSON.stringify({ actorName, reason, requestId, payloadHash, revision: revision + 1, result: reviewed.result,
      transferId: row.transferId, expenseId: row.expenseId }) } });
  return reviewed.result;
}

export async function drawerHistory(tx: Tx, businessId: string, rows: POSDrawerMovement[]) {
  const ids = rows.filter(row => row.revision).map(row => row.id);
  type Item = { action: string; actorName: string; at: Date; reason: string; requestId: string; revision: number;
    before: Reviewed['result']['before']; after: Reviewed['result']['after'] };
  const history = new Map<string, Item[]>();
  if (ids.length) {
    const logs = await tx.auditLog.findMany({ where: {
      businessId, resource, resourceId: { in: ids }, action: { in: ['correct', 'cancel'] },
    }, select: { resourceId: true, changes: true, action: true, createdAt: true } });
    for (const { resourceId, changes, action, createdAt } of logs) {
      const { actorName, reason, requestId, revision, result: { before, after } } = JSON.parse(changes!);
      const events = history.get(resourceId) ?? [];
      events.push({ action, actorName, at: createdAt, reason, requestId, revision, before, after });
      history.set(resourceId, events);
    }
    for (const events of history.values()) events.sort((a, b) => b.revision - a.revision);
  }
  return history;
}
