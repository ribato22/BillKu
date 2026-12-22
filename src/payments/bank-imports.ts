import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { BankStatementEntry, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min, isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { digest, inInvoiceUnits } from './bank-match';

type Tx = Prisma.TransactionClient;
export type Item = Pick<BankStatementEntry, 'date' | 'reference' | 'amount' | 'currencyCode' | 'currencyMinorUnit' | 'direction'>;
const resource = 'bank-import';

export class ImportStatus {
  @IsUUID() requestId!: string;
  @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
}

export class ImportChange {
  @IsIn(['move', 'cancel']) action!: 'move' | 'cancel';
  @Transform(({ obj }) => obj.revision) @IsInt() @Min(0) revision!: number;
  @IsOptional() @IsString() @MaxLength(128) accountId?: string;
}

export class ConfirmImportChange extends ImportChange {
  @IsUUID() requestId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @Transform(({ obj }) => obj.reason) @IsString() @MaxLength(500) reason!: string;
  @IsOptional() @Transform(({ obj }) => obj.acceptWarnings) @IsBoolean() acceptWarnings?: boolean;
}

export async function bankOwner(tx: Tx, { userId, businessId }: Pick<CurrentUserData, 'businessId' | 'userId'>) {
  const business = await tx.business.findFirst({ where: { id: businessId, userId }, select: { closedThrough: true } });
  if (!business) throw new ForbiddenException('Hanya pemilik usaha yang dapat mengelola impor bank.');
  return business;
}

export const importAuditId = (businessId: string, requestId: string) => 'import:' + businessId + ':' + requestId.toLowerCase();

export async function importStatus(tx: Tx, user: CurrentUserData, input: ImportStatus) {
  const { businessId, userId } = user;
  await bankOwner(tx, user);
  const audit = await tx.auditLog.findFirst({
    where: { businessId, id: importAuditId(businessId, input.requestId) },
    select: { userId: true, resource: true, resourceId: true, action: true, changes: true },
  });
  if (!audit) return { status: 'missing' };
  // Older audits contain only a hash over the entire CSV. Never ask for the
  // file to check status, or turn an unprovable outcome into a retry.
  const changed = { status: 'changed' };
  if (audit.userId !== userId || audit.resource !== resource || audit.action !== 'import' || !audit.changes) return changed;
  const saved = JSON.parse(audit.changes);
  if (!saved?.reviewVersion || saved.reviewVersion !== input.reviewVersion || !saved.result) return changed;
  const { imported, duplicates, excluded } = saved.result;
  if (![imported, duplicates, excluded ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) return changed;
  if (imported > 0) {
    const batch = await tx.bankImport.findFirst({
      where: { businessId, id: audit.resourceId, revision: 0, cancelledAt: null },
      select: { _count: { select: { entries: true } } },
    });
    if (batch?._count.entries !== imported) return changed;
  } else if (audit.resourceId !== businessId) return changed;
  return { status: 'saved', result: { imported, duplicates, ...(excluded != null && { excluded }) } };
}

export function accountKey(value: string) {
  return value.trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
}

export async function bankFor(tx: Tx, businessId: string, id: string, rows: Pick<Item, 'date' | 'currencyCode'>[]) {
  if (!id || typeof id !== 'string') throw new BadRequestException('Pilih rekening bank.');
  const bank = await tx.openingBalance.findFirst({ where: { businessId, kind: 'bank', id } });
  if (!bank) throw new NotFoundException('Rekening bank tidak ditemukan.');
  if (rows.some(r => r.currencyCode !== bank.currencyCode || jakartaDateKey(r.date) < jakartaDateKey(bank.date))) {
    throw new BadRequestException('Periksa mata uang dan tanggal saldo awal bank untuk seluruh mutasi.');
  }
  return bank;
}

export async function importWarnings(tx: Tx, businessId: string, key: string, items: Item[], exclude?: string) {
  if (!items.length) return [];
  const rows = await tx.bankStatementEntry.findMany({ where: { businessId, accountKey: { not: key },
    reference: { in: items.map(r => r.reference) } }, orderBy: [{ reference: 'asc' }, { id: 'asc' }] });
  const expected = new Map(items.map(r => [r.reference, r]));
  return rows.flatMap(row => {
    const item = expected.get(row.reference)!;
    if ((exclude && row.importId === exclude) || item.direction !== row.direction ||
        jakartaDateKey(item.date) !== jakartaDateKey(row.date) || inInvoiceUnits(row, item) !== item.amount) return [];
    return [{ reference: row.reference, account: row.account }];
  });
}

export const changeConflict = () => new ConflictException('Data impor berubah. Muat ulang dan tinjau kembali.');
export function requireReview(input: { reviewVersion?: string; acceptWarnings?: boolean }, version: string, warnings: unknown[]) {
  if (input.reviewVersion !== version) throw changeConflict();
  if (warnings.length && input.acceptWarnings !== true) {
    throw new ConflictException('Periksa kemungkinan mutasi ganda di rekening lain dan konfirmasi sebelum melanjutkan.');
  }
}

const includeEntries = {
  entries: { include: { _count: { select: { allocations: true } } }, orderBy: [{ date: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.BankImportInclude;
type Batch = Prisma.BankImportGetPayload<{ include: typeof includeEntries }>;

function summary(rows: Item[]) {
  return { count: rows.length, from: jakartaDateKey(rows[0].date), to: jakartaDateKey(rows[rows.length - 1].date),
    currencies: [...new Set(rows.map(r => r.currencyCode))], references: rows.map(r => r.reference) };
}

function blocked(batch: Batch, closedThrough: string | null) {
  if (batch.entries.some(r => r.invoiceId || r.paymentId || r.recordId || r._count.allocations)) return 'linked';
  if (batch.entries.some(r => isPeriodClosed(closedThrough, r.date))) return 'closed';
  return null;
}

async function previousMatches(tx: Tx, businessId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const matches = await tx.auditLog.findMany({ where: { businessId, resource: 'bank-reconciliation',
    resourceId: { in: ids }, action: { in: ['match', 'correct'] } }, select: { resourceId: true } });
  return new Set(matches.map(m => m.resourceId));
}

export async function importHistory(tx: Tx, user: CurrentUserData, page: number, pageSize: number) {
  const { businessId } = user;
  const { closedThrough } = await bankOwner(tx, user);
  const where = { businessId };
  const total = await tx.bankImport.count({ where });
  const batches = await tx.bankImport.findMany({ where, include: includeEntries, skip: (page - 1) * pageSize, take: pageSize,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const events = await tx.auditLog.findMany({ where: { businessId, resource, resourceId: { in: batches.map(b => b.id) },
    action: { in: ['move', 'cancel'] } }, select: { resourceId: true, changes: true, action: true, createdAt: true } });
  const history = await previousMatches(tx, businessId, batches.flatMap(b => b.entries.map(r => r.id)));
  const data = batches.map(b => {
    const { id, account, accountId, createdAt, cancelledAt, revision } = b;
    const changes = events.filter(e => e.resourceId === id).map(e => {
      const { source, target, reason, actorName, revision } = JSON.parse(e.changes!);
      return { revision, source, target, reason, actorName, action: e.action, createdAt: e.createdAt };
    }).sort((a, b) => b.revision - a.revision);
    const details = cancelledAt ? JSON.parse(b.cancelledSummary!) : summary(b.entries);
    return { ...details, id, account, accountId, createdAt, cancelledAt, revision, changes, legacy: !createdAt,
      hasHistory: b.entries.some(r => history.has(r.id)), blocked: blocked(b, closedThrough) };
  });
  return { data, meta: { total, page, pageSize } };
}

export async function changeImport(tx: Tx, user: CurrentUserData, id: string, input: ImportChange, confirm?: ConfirmImportChange,
  checkOnly = false) {
  const { businessId, userId } = user;
  const { closedThrough } = await bankOwner(tx, user);
  const { action, revision, accountId } = input;
  const reason = typeof confirm?.reason === 'string' ? confirm.reason.trim() : '';
  if (!['move', 'cancel'].includes(action) || !Number.isSafeInteger(revision) || revision < 0 ||
      (action === 'move' ? !accountId : accountId !== undefined) ||
      (confirm && (!isUUID(confirm.requestId) || !reason || reason.length > 500))) {
    throw new BadRequestException('Periksa pilihan rekening, versi impor, dan alasan.');
  }
  const auditId = confirm && 'revise-import:' + businessId + ':' + confirm.requestId.toLowerCase();
  const payloadHash = digest([id, action, revision, accountId, reason, confirm?.reviewVersion, confirm?.acceptWarnings]);
  if (auditId) {
    const prior = await tx.auditLog.findFirst({ where: { id: auditId, businessId } });
    if (prior) {
      const saved = prior.changes && JSON.parse(prior.changes);
      if (!saved || saved.payloadHash !== payloadHash) throw changeConflict();
      if (checkOnly) {
        const current = await tx.bankImport.findFirst({ where: { businessId, id },
          select: { revision: true, cancelledAt: true, accountId: true } });
        if (!current) return { status: 'deleted' };
        if (prior.userId !== userId || prior.resource !== resource || prior.resourceId !== id || prior.action !== action ||
          current.revision !== revision + 1 || saved.revision !== current.revision ||
          (action === 'cancel' ? !current.cancelledAt : current.cancelledAt || current.accountId !== accountId)) throw changeConflict();
        return { status: 'saved' };
      }
      return { id };
    }
  }
  const batch = await tx.bankImport.findFirst({ where: { businessId, id }, include: includeEntries });
  if (!batch) {
    if (checkOnly) return { status: 'deleted' };
    throw new NotFoundException('Impor tidak ditemukan.');
  }
  const entries = batch.entries;
  if (batch.cancelledAt || batch.revision !== revision || !entries.length || entries.some(r => r.businessId !== businessId)) throw changeConflict();
  await assertPeriodOpen(tx, businessId, ...entries.map(e => e.date));
  if (blocked(batch, closedThrough)) throw new ConflictException('Impor masih memiliki mutasi yang terhubung atau dibalik.');
  if (action === 'cancel' && (await previousMatches(tx, businessId, entries.map(e => e.id))).size) {
    throw new ConflictException('Riwayat pencocokan harus dipertahankan. Impor tidak dapat dibatalkan.');
  }
  const bank = accountId ? await bankFor(tx, businessId, accountId, entries) : null;
  if (bank && (bank.id === batch.accountId || entries.some(r => r.accountKey === bank.accountKey))) {
    throw new BadRequestException('Pilih rekening tujuan yang berbeda.');
  }
  if (bank && await tx.bankStatementEntry.count({ where: { businessId, accountKey: bank.accountKey,
    reference: { in: entries.map(r => r.reference) } } })) {
    throw new ConflictException('Referensi mutasi sudah dipakai pada rekening tujuan.');
  }
  const warnings = bank ? await importWarnings(tx, businessId, bank.accountKey, entries, id) : [];
  const details = summary(entries);
  const source = batch.account, target = bank?.account ?? null;
  const rows = entries.map(r => ({ date: jakartaDateKey(r.date), reference: r.reference, amount: Number(r.amount),
    direction: r.direction, currencyCode: r.currencyCode, currencyMinorUnit: r.currencyMinorUnit }));
  const preview = { ...details, source, target, rows, warnings };
  const reviewVersion = digest([businessId, id, revision, action, accountId, bank?.version, preview,
    entries.map(e => [e.id, e.matchVersion])]);
  if (!confirm || !auditId) return { ...preview, reviewVersion };
  requireReview(confirm, reviewVersion, warnings);
  if (checkOnly) return { status: 'missing' };
  const updated = await tx.bankImport.updateMany({ where: { id, businessId, revision, cancelledAt: null },
    data: { revision: { increment: 1 }, ...(bank ? { accountId: bank.id, account: bank.account } :
      { cancelledAt: new Date(), cancelledSummary: JSON.stringify(details) }) } });
  if (updated.count !== 1) throw changeConflict();
  const where = { businessId, importId: id, invoiceId: null, paymentId: null, recordId: null, allocations: { none: {} } };
  const changed = bank ? await tx.bankStatementEntry.updateMany({ where, data: { account: bank.account,
    accountKey: bank.accountKey, matchVersion: { increment: 1 } } }) : await tx.bankStatementEntry.deleteMany({ where });
  if (changed.count !== entries.length) throw changeConflict();
  await tx.auditLog.create({ data: { id: auditId, businessId, userId, resource, resourceId: id, action,
    changes: JSON.stringify({ source, target, accountId, reason, actorName: user.email, payloadHash, revision: revision + 1,
      count: rows.length, warnings, ...(bank ? {} : { rows }) }) } });
  return { id };
}
