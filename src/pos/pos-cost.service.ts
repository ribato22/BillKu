import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { IsIn, IsOptional, isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { HistoricalCostQuery } from '../invoices/historical-cost.dto';
import { digest } from '../invoices/return-allocation';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { catalogCurrency, posScope } from '../reports/report-currency';
import { reportDateRange } from '../reports/report-period';

export class PosCostQuery extends HistoricalCostQuery {
  @IsOptional() @IsIn(['0', '1']) missing?: string;
}

export type PreviewPosCost = { reviewVersion: string; items: { id: string; unitCost: number }[] };
export type SavePosCost = PreviewPosCost & { reason: string; requestId: string };
type Tx = Prisma.TransactionClient;
const resource = 'pos-cost';
const receiptFields = {
  id: true, receiptNumber: true, createdAt: true, currencyCode: true, currencyMinorUnit: true, total: true, taxAmount: true,
  items: { orderBy: { id: 'asc' }, select: { id: true, productName: true, qty: true, costAmount: true } },
} as const;
type Receipt = Prisma.POSTransactionGetPayload<{ select: typeof receiptFields }>;
type Amount = ReturnType<typeof documentAmount>;
type Result = { knownCost: Amount; costAfter: Amount; grossAfter: Amount };
type Event = {
  revision: number; reason: string; payloadHash: string; result: Result; currencyCode: string; currencyMinorUnit: number;
  items: { id: string; before: Amount | null; after: Amount; unitCost: number }[];
};

async function owner(tx: Tx, user: CurrentUserData) {
  const business = await tx.business.findFirst({ where: { id: user.businessId, userId: user.userId },
    select: { closedThrough: true, closingRevision: true } });
  if (!business || user.role !== 'owner') throw new ForbiddenException('Hanya pemilik yang dapat meninjau HPP struk.');
  return business;
}

const auditScope = (businessId: string) => ({ businessId, resource, id: { startsWith: resource + ':' + businessId + ':' } });
async function history(tx: Tx, businessId: string, receipts: Receipt[]) {
  const events = await tx.auditLog.findMany({
    where: { ...auditScope(businessId), resourceId: { in: receipts.map(row => row.id) } },
    select: { id: true, resourceId: true, changes: true, createdAt: true },
  });
  return events.map(log => ({ ...log, changes: JSON.parse(log.changes!) as Event }))
    .sort((a, b) => b.changes.revision - a.changes.revision);
}

function view(receipt: Receipt, business: Awaited<ReturnType<typeof owner>>, events: Awaited<ReturnType<typeof history>>) {
  const logs = events.filter(log => log.resourceId === receipt.id);
  // A line is correctable only if the first manual entry replaced an unknown
  // cost. A zero captured at the register is a real, immutable valuation.
  const manual = new Set<string>();
  for (const { changes } of logs) {
    if (changes.currencyCode !== receipt.currencyCode || changes.currencyMinorUnit !== receipt.currencyMinorUnit) continue;
    for (const item of changes.items) if (item.before === null) manual.add(item.id);
  }
  let knownCost = 0n;
  const items = receipt.items.map(item => {
    const cost = item.costAmount === null ? null : BigInt(item.costAmount);
    knownCost += cost ?? 0n;
    return { ...item, costAmount: cost === null ? null : documentAmount(cost), editable: cost === null || manual.has(item.id) };
  });
  return {
    id: receipt.id, receiptNumber: receipt.receiptNumber, date: jakartaDateKey(receipt.createdAt),
    currencyCode: receipt.currencyCode!, currencyMinorUnit: receipt.currencyMinorUnit!,
    closed: isPeriodClosed(business.closedThrough, receipt.createdAt),
    reviewVersion: digest([receipt, business.closingRevision, logs.map(log => log.id)]),
    revenue: documentAmount(receipt.total - receipt.taxAmount), knownCost: documentAmount(knownCost), items,
    history: logs.map(({ changes, createdAt }) => ({ reason: changes.reason, createdAt, ...changes.result })),
  };
}

function validate(dto: PreviewPosCost) {
  if (!Array.isArray(dto?.items) || !dto.items.length || dto.items.length > 100 ||
      typeof dto.reviewVersion !== 'string' || !/^[a-f0-9]{64}$/.test(dto.reviewVersion) ||
      dto.items.some(row => typeof row?.id !== 'string' || !row.id || !Number.isSafeInteger(row.unitCost) || row.unitCost < 0) ||
      new Set(dto.items.map(row => row.id)).size !== dto.items.length) {
    throw new BadRequestException('Periksa baris struk dan HPP per satuan.');
  }
}

async function plan(tx: Tx, businessId: string, business: Awaited<ReturnType<typeof owner>>, id: string, dto: PreviewPosCost) {
  const receipt = await tx.pOSTransaction.findFirst({
    where: { businessId, session: { businessId }, id, voidedAt: null, returns: { none: { cancelledAt: null } },
      currencyCode: { not: null }, currencyMinorUnit: { not: null } },
    select: receiptFields,
  });
  if (!receipt) throw new NotFoundException('Struk tidak tersedia untuk peninjauan HPP.');
  const current = view(receipt, business, await history(tx, businessId, [receipt]));
  if (current.closed) throw new ConflictException('Bulan penjualan sudah ditutup.');
  if (current.reviewVersion !== dto.reviewVersion) throw new ConflictException('HPP berubah. Tinjau kembali struk.');
  const lines = new Map(current.items.map(item => [item.id, item]));
  const changes: Event['items'] = [];
  let costAfter = BigInt(current.knownCost);
  for (const row of dto.items) {
    const item = lines.get(row.id);
    if (!item?.editable) throw new BadRequestException('HPP dari persediaan tidak dapat diubah.');
    const value = BigInt(row.unitCost) * BigInt(item.qty);
    const before = item.costAmount;
    if (before === null || BigInt(before) !== value) {
      changes.push({ id: item.id, before, after: documentAmount(value), unitCost: row.unitCost });
      costAfter += value - BigInt(before ?? 0);
    }
    lines.delete(item.id);
  }
  if (Array.from(lines.values()).some(item => item.costAmount === null)) throw new BadRequestException('Lengkapi semua HPP yang kosong.');
  if (!changes.length) throw new BadRequestException('HPP struk belum berubah.');
  const result = { knownCost: current.knownCost, costAfter: documentAmount(costAfter),
    grossAfter: documentAmount(BigInt(current.revenue) - costAfter) };
  return { current, changes, result };
}

@Injectable()
export class PosCostService {
  constructor(private readonly db: PrismaService) {}

  async list(user: CurrentUserData, options: PosCostQuery) {
    const { page = 1, limit = 10, missing } = options;
    const { businessId } = user;
    if ((page - 1) * limit > 2147483647) throw new BadRequestException('Halaman HPP tidak valid.');
    return this.db.$transaction(async tx => {
      const business = await owner(tx, user);
      const { currencyCode } = await catalogCurrency(tx, businessId, options.currencyCode);
      const ids = missing === '1' ? [] : await tx.auditLog.groupBy({ by: ['resourceId'], where: auditScope(businessId) });
      const incomplete = { items: { some: { costAmount: null } } };
      const manual = { id: { in: ids.map(row => row.resourceId) } };
      const where = { ...posScope(businessId, currencyCode, reportDateRange(options.from, options.to)),
        returns: { none: { cancelledAt: null } }, ...(missing === '1' ? incomplete : missing === '0' ? manual : { OR: [incomplete, manual] }) };
      const total = await tx.pOSTransaction.count({ where });
      const rows = await tx.pOSTransaction.findMany({ where, select: receiptFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, skip: (page - 1) * limit });
      const events = await history(tx, businessId, rows);
      return { receipts: rows.map(row => view(row, business, events)), page, total, totalPages: Math.ceil(total / limit) };
    });
  }

  async preview(user: CurrentUserData, id: string, dto: PreviewPosCost) {
    validate(dto);
    return this.db.$transaction(async tx => (await plan(tx, user.businessId, await owner(tx, user), id, dto)).result);
  }

  async save(user: CurrentUserData, id: string, dto: SavePosCost) {
    validate(dto);
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (!reason || reason.length > 500 || !isUUID(dto.requestId, '4')) throw new BadRequestException('Periksa alasan dan referensi HPP.');
    const { businessId, userId } = user;
    const request = resource + ':' + businessId + ':' + dto.requestId.toLowerCase();
    const payloadHash = digest([userId, id, dto.reviewVersion, reason, dto.items.map(row => [row.id, row.unitCost])]);
    return this.db.$transaction(async tx => {
      const business = await owner(tx, user);
      // A lost response can be retried after a newer correction or a month
      // close. Return the original result without repeating any mutation.
      const prior = await tx.auditLog.findUnique({ where: { id: request } });
      if (prior) {
        const event = JSON.parse(prior.changes!) as Event;
        if (event.payloadHash !== payloadHash) throw new ConflictException('Referensi HPP sudah digunakan untuk perubahan lain.');
        return event.result;
      }
      const { current, changes, result } = await plan(tx, businessId, business, id, dto);
      for (const change of changes) {
        await tx.pOSTransactionItem.update({ where: { id: change.id, transactionId: id },
          data: { costAmount: String(change.after) } });
      }
      const event: Event = { payloadHash, reason, revision: current.history.length + 1,
        currencyCode: current.currencyCode, currencyMinorUnit: current.currencyMinorUnit, items: changes, result };
      await tx.auditLog.create({ data: { id: request, businessId, userId, resource, resourceId: id,
        action: current.history.length ? 'correct' : 'update', changes: JSON.stringify(event) } });
      return result;
    });
  }
}
