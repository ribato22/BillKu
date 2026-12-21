import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { POSPaymentMethod, Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { digest } from '../invoices/return-allocation';
import { assertRegisterAccount } from '../payments/cash-account';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { assertPosActor } from './pos-actor';
import { assertReturnAllocation, drawerAccount, planReturn, postReturn, refundShift, returnItems, returnedLines, reviseReturn } from './pos-return';
import { restoreStock } from './restore-stock';
import { minorAmount, saleView } from './sale';
import { readShift } from './shift';

export type Adjustment = {
  mode: 'correct' | 'void' | 'return' | 'reviseReturn' | 'cancelReturn';
  returnId?: string;
  saleVersion?: string;
  items?: { id: string; unitPrice?: number; qty?: number; restock?: boolean }[];
  paymentMethod?: string;
  discount?: number;
  taxPercent?: number;
  cashReceived?: number;
  cashAccountId?: string | null;
};
export type SaveAdjustment = Adjustment & { reason: string; requestId: string; reviewVersion: string };

type Tx = Prisma.TransactionClient;
const resource = 'pos-adjustment';
const invalid = () => new BadRequestException('Periksa metode, nominal, dan baris struk yang dipilih.');
const stale = () => new ConflictException('Struk atau sif berubah. Tinjau kembali sebelum menyimpan.');
const max = 9223372036854775807n;
const optionalAmount = (amount: bigint | null) => amount === null ? null : documentAmount(amount);

const supervisorMode = (mode: Adjustment['mode']) => mode === 'void' || mode === 'return';

async function authorizedShop(tx: Tx, user: CurrentUserData, dto?: Adjustment) {
  const role = await assertPosActor(tx, user.businessId, user.userId, ['supervisor']);
  if (user.role !== role || role !== 'owner' && (role !== 'supervisor' ||
    dto && (!supervisorMode(dto.mode) || dto.cashAccountId != null))) {
    throw new ForbiddenException('Peran Anda tidak dapat melakukan perubahan ini.');
  }
  const shop = await tx.business.findUnique({ where: { id: user.businessId },
    select: { closedThrough: true, closingRevision: true } });
  if (!shop) throw stale();
  return shop;
}

async function receipt(tx: Tx, businessId: string, id: string) {
  const row = await tx.pOSTransaction.findFirst({
    where: { id, businessId, session: { businessId } },
    include: {
      items: { orderBy: { id: 'asc' } },
      returns: { where: { cancelledAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
      bankAllocation: true, session: { select: { closedAt: true, drawerAccountId: true } },
    },
  });
  if (!row) throw new NotFoundException('Struk tidak ditemukan.');
  if (row.returns.some(r => r.businessId !== businessId || r.currencyCode !== row.currencyCode ||
    r.currencyMinorUnit !== row.currencyMinorUnit)) throw stale();
  const logs = await tx.auditLog.findMany({
    where: { businessId, resource, resourceId: id, id: { startsWith: resource + ':' + businessId + ':' } },
    select: { id: true, userId: true, changes: true, createdAt: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return { row, logs, saleVersion: digest([row, logs.map(log => log.id)]) };
}

export type Ticket = Awaited<ReturnType<typeof receipt>>['row'];

function validate(dto: Adjustment) {
  const revising = dto?.mode === 'reviseReturn' || dto?.mode === 'cancelReturn';
  if (!dto || !['correct', 'void', 'return', 'reviseReturn', 'cancelReturn'].includes(dto.mode) ||
      (revising ? typeof dto.returnId !== 'string' || !dto.returnId.trim() || dto.returnId.length > 128 ||
        dto.cashAccountId !== undefined || dto.paymentMethod !== undefined : dto.returnId !== undefined) ||
      dto.mode === 'cancelReturn' && dto.items !== undefined ||
      dto.cashAccountId != null && (typeof dto.cashAccountId !== 'string' || !dto.cashAccountId.trim() || dto.cashAccountId.length > 128) ||
      dto.items !== undefined && (!Array.isArray(dto.items) || dto.items.length > 100 ||
        dto.items.some(item => typeof item?.id !== 'string' || !item.id) ||
        new Set(dto.items.map(item => item.id)).size !== dto.items.length) ||
      (dto.mode === 'correct' || dto.paymentMethod !== undefined) &&
        !Object.values(POSPaymentMethod).includes(dto.paymentMethod as POSPaymentMethod) ||
      dto.mode !== 'correct' && (dto.taxPercent !== undefined || dto.discount !== undefined || dto.cashReceived !== undefined) ||
      dto.mode === 'void' && (dto.paymentMethod !== undefined || dto.items !== undefined || dto.cashAccountId !== undefined)) throw invalid();
}

// Corrections never change quantities or inventory. A wrong basket is voided
// and registered again, retaining both the original receipt and the reversal.
function correction(row: Ticket, dto: Adjustment, paymentMethod: POSPaymentMethod, cashAccountId: string | null) {
  const prices = new Map((dto.items ?? []).map(item => {
    if (item.qty !== undefined || item.restock !== undefined) throw invalid();
    return [item.id, minorAmount(item.unitPrice!)] as const;
  }));
  let subtotal = row.subtotal;
  const changes = [];
  for (const item of row.items) {
    const unitPrice = prices.get(item.id);
    prices.delete(item.id);
    if (unitPrice === undefined || unitPrice === item.unitPrice) continue;
    const amount = unitPrice * BigInt(item.qty) - item.discount;
    if (amount < 0n || amount > max) throw invalid();
    subtotal += amount - item.amount;
    changes.push({ id: item.id, productName: item.productName, qty: item.qty, unitPrice, amount, originalPrice: item.unitPrice });
  }
  const discount = dto.discount === undefined ? row.discount : minorAmount(dto.discount);
  if (prices.size || subtotal < discount || subtotal > max) throw invalid();
  const net = subtotal - discount;
  const taxPercent = dto.taxPercent === undefined ? row.taxPercent : dto.taxPercent;
  if (taxPercent === null && row.taxAmount > 0n && net !== row.total - row.taxAmount) {
    throw new BadRequestException('Isi tarif pajak untuk menghitung ulang struk lama.');
  }
  if (taxPercent !== null && (!Number.isInteger(taxPercent) || taxPercent < 0 || taxPercent > 100)) throw invalid();
  const taxAmount = taxPercent === null ? row.taxAmount : (net * BigInt(taxPercent) + 50n) / 100n;
  const total = net + taxAmount;
  const cashReceived = paymentMethod !== 'cash' || !total ? null : dto.cashReceived === undefined
    ? paymentMethod === row.paymentMethod && total === row.total ? row.cashReceived : total
    : minorAmount(dto.cashReceived);
  if (total > max || cashReceived !== null && cashReceived < total) throw invalid();
  if (!changes.length && total === row.total && discount === row.discount && taxAmount === row.taxAmount &&
    paymentMethod === row.paymentMethod && cashAccountId === row.cashAccountId && cashReceived === row.cashReceived) {
    throw new ConflictException('Belum ada perubahan pada struk.');
  }
  return { changes, data: { paymentMethod, cashAccountId, subtotal, discount, taxPercent, taxAmount, total,
    cashReceived, changeAmount: cashReceived === null ? null : cashReceived - total } };
}

// Read and validate the drawer in the same transaction as the posting. Only
// a net outflow consumes cash. A smaller refund can repair an old negative shift.
async function checkCash(tx: Tx, user: CurrentUserData, row: Ticket, sessionId: string | null, required: bigint) {
  if (required <= 0n) return null;
  if (!sessionId) throw stale();
  const shift = await readShift(tx, user.businessId, sessionId);
  if (shift.currencyCode !== row.currencyCode || shift.currencyMinorUnit !== row.currencyMinorUnit) throw stale();
  const available = BigInt(shift.expectedCash);
  if (available < required) {
    const ownShift = shift.cashierId === user.userId;
    if (!ownShift && user.role !== 'owner') throw new ConflictException('Saldo laci tidak cukup. Hubungi pemilik usaha.');
    throw new ConflictException({
      statusCode: 409, code: 'INSUFFICIENT_CASH', message: 'Uang tunai di laci tidak cukup untuk perubahan ini.',
      available: documentAmount(available), required: documentAmount(required), shortage: documentAmount(required - available),
      currencyCode: shift.currencyCode, currencyMinorUnit: shift.currencyMinorUnit, sessionId, shiftVersion: shift.shiftVersion,
      canTopUp: ownShift && !shift.closedAt && !!shift.drawerAccountId,
    });
  }
  return [shift.shiftVersion, shift.closedAt, shift.drawerAccountId];
}

async function plan(tx: Tx, user: CurrentUserData, shop: Awaited<ReturnType<typeof authorizedShop>>, id: string, dto: Adjustment) {
  const { businessId } = user;
  const { row, saleVersion } = await receipt(tx, businessId, id);
  if (dto.saleVersion !== undefined && dto.saleVersion !== saleVersion) throw stale();
  const now = new Date();
  if (row.voidedAt || !row.currencyCode || row.currencyMinorUnit === null) throw stale();
  // Earlier returns determine the rounded share of each later unit. Only the
  // latest active refund can be replaced without repricing subsequent refunds.
  const target = dto.returnId ? row.returns[0] : null;
  if (dto.returnId && target?.id !== dto.returnId) {
    throw new ConflictException('Pilih retur aktif terakhir pada struk ini.');
  }
  if (target && isPeriodClosed(shop.closedThrough, target.createdAt)) {
    throw new ConflictException('Periode retur sudah ditutup.');
  }
  if (target && await tx.posRefundAllocation.findUnique({ where: { returnId: target.id } })) {
    throw new ConflictException('Lepaskan pencocokan refund di Rekonsiliasi Bank sebelum mengubah retur.');
  }
  if (target) assertReturnAllocation(row, target);
  const returning = dto.mode === 'return' || !!target;
  if (isPeriodClosed(shop.closedThrough, now) || !returning && isPeriodClosed(shop.closedThrough, row.createdAt)) {
    throw new ConflictException('Periode struk sudah ditutup.');
  }
  if (!returning && row.bankAllocation) throw new ConflictException('Lepaskan pencocokan mutasi bank lebih dahulu.');
  if (!returning && row.returns.length) throw new ConflictException('Struk yang sudah diretur tidak dapat dikoreksi atau dibatalkan.');
  const paymentMethod = (target?.paymentMethod ?? dto.paymentMethod ?? row.paymentMethod) as POSPaymentMethod;
  const requested = target ? target.cashAccountId : dto.cashAccountId !== undefined ? dto.cashAccountId :
    user.role === 'owner' && paymentMethod === row.paymentMethod ? row.cashAccountId : null;
  const refund = dto.mode === 'return' || dto.mode === 'reviseReturn'
    ? await planReturn(tx, row, user.userId, dto, paymentMethod, requested, target) : null;
  const cashAccountId = dto.mode === 'correct' && paymentMethod === 'cash'
    ? drawerAccount(row.session.drawerAccountId, dto.cashAccountId, requested) : refund ? refund.data.cashAccountId : requested;
  const account = dto.mode === 'void' ? null :
    await assertRegisterAccount(tx, businessId, row.currencyCode, target?.createdAt ?? (returning ? now : row.createdAt), cashAccountId);
  if (account && !target) {
    const allowedDrawer = paymentMethod === 'cash' ? (refund ? refund.data.sessionId : row.sessionId) : null;
    if (await tx.pOSSession.findFirst({ where: { businessId, drawerAccountId: account.id, closedAt: null,
      ...(allowedDrawer && { id: { not: allowedDrawer } }) }, select: { id: true } })) {
      throw new ConflictException('Rekening laci sedang dipakai. Pilih rekening lain atau tutup sif terlebih dahulu.');
    }
  }
  const edit = dto.mode === 'correct' ? correction(row, dto, paymentMethod, cashAccountId) : null;
  const cashReview = returning
    ? refund && paymentMethod === 'cash'
      ? await checkCash(tx, user, row, refund.data.sessionId, refund.data.total - (target?.total ?? 0n))
      : null
    : await checkCash(tx, user, row, row.sessionId, (row.paymentMethod === 'cash' ? row.total : 0n)
      - (edit?.data.paymentMethod === 'cash' ? edit.data.total : 0n));
  const beforeTotal = row.total - row.returns.reduce((sum, r) => sum + r.total, 0n);
  const afterTotal = returning ? beforeTotal + (target?.total ?? 0n) - (refund?.data.total ?? 0n) : edit?.data.total ?? 0n;
  // Keep the names reviewed by the owner in the event even if the account
  // changes later. These private details never go through saleView.
  const previous = edit && row.cashAccountId && row.cashAccountId !== cashAccountId
    ? await tx.openingBalance.findFirst({ where: { id: row.cashAccountId, businessId }, select: { account: true } })
    : account;
  const beforeAccountName = row.cashAccountId ? previous?.account ?? null : null;
  const result = {
    mode: dto.mode, beforeTotal: documentAmount(beforeTotal), beforePaymentMethod: target?.paymentMethod ?? row.paymentMethod,
    ...(target && { returnId: target.id, beforeRefund: documentAmount(target.total), beforeItems: returnItems(target) }),
    paymentMethod, cashAccountId,
    ...(edit && {
      beforeCashAccountId: row.cashAccountId, beforeAccountName, accountName: account?.account ?? null,
      beforeCashReceived: optionalAmount(row.cashReceived), cashReceived: optionalAmount(edit.data.cashReceived),
      beforeChangeAmount: optionalAmount(row.changeAmount), changeAmount: optionalAmount(edit.data.changeAmount),
    }),
    afterTotal: documentAmount(afterTotal),
    discount: documentAmount(refund?.discount ?? edit?.data.discount ?? 0n),
    taxAmount: documentAmount(refund?.data.taxAmount ?? edit?.data.taxAmount ?? 0n),
    refund: documentAmount(refund?.data.total ?? 0n),
    items: refund?.lines.map(({ previousQty, restoredCost, ...line }) => line) ??
      edit?.changes.map(({ id, productName, qty, unitPrice, originalPrice }) => ({
        id, productName, qty, unitPrice: documentAmount(unitPrice), beforeUnitPrice: documentAmount(originalPrice),
      })) ?? [],
    reviewVersion: digest([shop, saleVersion, account, beforeAccountName, dto.mode, edit, refund, jakartaDateKey(now),
      ...(cashReview ?? [])]),
  };
  return { row, edit, refund, target, now, result };
}

async function apply(tx: Tx, user: CurrentUserData, change: Awaited<ReturnType<typeof plan>>, reason: string) {
  const { businessId, userId } = user;
  const { row, edit, refund, target, now } = change;
  if (target) return reviseReturn(tx, row, target, refund, userId, now, reason);
  if (refund) return postReturn(tx, refund, userId, row.receiptNumber, now, reason);
  if (edit) {
    for (const { id, unitPrice, amount } of edit.changes) {
      await tx.pOSTransactionItem.update({ where: { id, transactionId: row.id }, data: { unitPrice, amount } });
    }
    await tx.pOSTransaction.update({ where: { id: row.id, businessId }, data: { ...edit.data, correctedAt: now } });
  } else {
    for (const item of row.items) {
      if (item.productId) await restoreStock(tx, {
        businessId, actorId: userId, itemId: item.id, qty: item.qty, previousQty: 0,
        sourceId: item.id, reference: row.receiptNumber, reason, createdAt: now,
      });
    }
    await tx.pOSTransaction.update({ where: { id: row.id, businessId }, data: { voidedAt: now } });
  }
  if (row.session.closedAt) {
    const aggregate = await tx.pOSTransaction.aggregate({
      where: { businessId, sessionId: row.sessionId, voidedAt: null }, _sum: { total: true }, _count: true,
    });
    await tx.pOSSession.update({ where: { id: row.sessionId, businessId },
      data: { totalSales: aggregate._sum.total ?? 0n, totalTx: aggregate._count } });
  }
}

type Event = { payloadHash: string; requestId: string; reason: string; result: Awaited<ReturnType<typeof plan>>['result'] };

function visibleResult(user: CurrentUserData, result: Event['result']) {
  return user.role === 'owner' ? result : { ...result, cashAccountId: null };
}

@Injectable()
export class PosAdjustmentService {
  constructor(private readonly db: PrismaService) {}

  async detail(user: CurrentUserData, id: string) {
    return this.db.$transaction(async tx => {
      const shop = await authorizedShop(tx, user);
      const owner = user.role === 'owner';
      const { row, logs, saleVersion } = await receipt(tx, user.businessId, id);
      const { session, bankAllocation, returns, ...ticket } = row;
      const latest = owner ? returns[0] : null;
      const active = owner ? await refundShift(tx, row, user.userId) : null;
      return {
        saleVersion, sale: saleView({ ...ticket, cashAccountId: owner ? ticket.cashAccountId : null,
          returns: returns.map(({ total }) => ({ total })) }),
        saleDrawerAccountId: owner ? session.drawerAccountId : null,
        refundDrawerAccountId: active?.drawerAccountId ?? null,
        closed: isPeriodClosed(shop.closedThrough, row.createdAt), matched: !!bankAllocation,
        missingCosts: row.items.filter(item => item.costAmount === null).map(item => item.id),
        returned: Array.from(returnedLines(returns).values()),
        latestReturn: latest ? {
          id: latest.id, createdAt: latest.createdAt, total: documentAmount(latest.total),
          paymentMethod: latest.paymentMethod, cashAccountId: latest.cashAccountId,
          matched: !!await tx.posRefundAllocation.findUnique({ where: { returnId: latest.id } }),
          closed: isPeriodClosed(shop.closedThrough, latest.createdAt), items: returnItems(latest),
        } : null,
        history: logs.filter(log => owner || log.userId === user.userId).flatMap(({ changes, createdAt }) => {
          const { requestId, reason, result } = JSON.parse(changes!) as Event;
          if (!owner && !supervisorMode(result.mode)) return [];
          return [{ requestId, reason, createdAt, ...visibleResult(user, result) }];
        }),
      };
    });
  }

  async preview(user: CurrentUserData, id: string, dto: Adjustment) {
    validate(dto);
    return this.db.$transaction(async tx => {
      const shop = await authorizedShop(tx, user, dto);
      return visibleResult(user, (await plan(tx, user, shop, id, dto)).result);
    });
  }

  async save(user: CurrentUserData, id: string, dto: SaveAdjustment) {
    validate(dto);
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (!reason || reason.length > 500 || !isUUID(dto.requestId, '4') ||
      typeof dto.reviewVersion !== 'string' || !/^[a-f0-9]{64}$/.test(dto.reviewVersion)) {
      throw new BadRequestException('Periksa alasan dan referensi perubahan struk.');
    }
    const { businessId, userId } = user;
    const requestId = dto.requestId.toLowerCase();
    const request = resource + ':' + businessId + ':' + requestId;
    const payloadHash = digest([userId, id, reason, dto.mode, dto.saleVersion, dto.reviewVersion, dto.paymentMethod, dto.discount,
      dto.taxPercent, dto.cashReceived, dto.cashAccountId === undefined, dto.cashAccountId,
      dto.items?.map(item => [item.id, item.qty, item.restock, item.unitPrice]), ...(dto.returnId ? [dto.returnId] : [])]);
    return this.db.$transaction(async tx => {
      const shop = await authorizedShop(tx, user, dto);
      const prior = await tx.auditLog.findUnique({ where: { id: request } });
      if (prior) {
        const event = JSON.parse(prior.changes!) as Event;
        if (event.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah digunakan.');
        return visibleResult(user, event.result);
      }
      const change = await plan(tx, user, shop, id, dto);
      if (change.result.reviewVersion !== dto.reviewVersion) throw stale();
      await apply(tx, user, change, reason);
      const { row, result, edit } = change;
      const changes = JSON.stringify({ payloadHash, requestId, reason, result, edit,
        before: { subtotal: row.subtotal, discount: row.discount, taxPercent: row.taxPercent, taxAmount: row.taxAmount,
          cashReceived: row.cashReceived, changeAmount: row.changeAmount, cashAccountId: row.cashAccountId },
      }, (_, value) => typeof value === 'bigint' ? value.toString() : value);
      await tx.auditLog.create({ data: { id: request, businessId, userId, resource, resourceId: id,
        action: dto.mode, changes, createdAt: change.now } });
      return visibleResult(user, result);
    });
  }
}
