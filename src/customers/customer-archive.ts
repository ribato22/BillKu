import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayUnique, IsArray, IsBoolean, IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';
import { createHash } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale } from '../reports/report-currency';
import { inventory, revokeAll } from './customer-links.service';

type Tx = Prisma.TransactionClient;
export class ArchiveCustomerDto {
  @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  @Transform(({ obj }) => obj.revokeLinks)
  @IsBoolean() revokeLinks!: boolean;
}
export class RestoreCustomerDto {
  @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  @IsArray() @ArrayUnique() @IsString({ each: true }) @IsNotEmpty({ each: true })
  @MaxLength(128, { each: true }) resumeIds!: string[];
}

const documentSelect = { ...invoiceBalanceSelect, id: true, status: true, currencyMinorUnit: true } as const;
type Invoice = Prisma.InvoiceGetPayload<{ select: typeof documentSelect }>;

function balances(documents: Invoice[]) {
  const groups = new Map<string, { currencyMinorUnit: number; receivable: bigint; credit: bigint }>();
  for (const invoice of documents) {
    const { currencyCode, currencyMinorUnit: digits } = invoice;
    const { remaining, overpaid } = getInvoiceBalance(invoice);
    const open = invoice.status === 'paid' ? 0n : remaining;
    if (!open && !overpaid) continue;
    const group = groups.get(currencyCode) ?? { currencyMinorUnit: digits, receivable: 0n, credit: 0n };
    const precision = Math.max(group.currencyMinorUnit, digits);
    const previous = currencyScale(group.currencyMinorUnit, precision);
    const factor = currencyScale(digits, precision);
    groups.set(currencyCode, { currencyMinorUnit: precision, receivable: previous * group.receivable + factor * open,
      credit: previous * group.credit + factor * overpaid });
  }
  return Array.from(groups, ([currencyCode, group]) => ({ currencyCode, currencyMinorUnit: group.currencyMinorUnit,
    receivable: documentAmount(group.receivable), credit: documentAmount(group.credit) }));
}

export async function archivePreview(tx: Tx, businessId: string, id: string) {
  const customer = await tx.customer.findFirst({
    where: { businessId, id },
    select: { name: true, deletedAt: true, updatedAt: true,
      invoices: { where: { businessId, status: { not: 'draft' } }, orderBy: { id: 'asc' }, select: documentSelect },
      recurringInvoices: { where: { businessId }, orderBy: { id: 'asc' },
        select: { id: true, nextDueDate: true, frequency: true, isActive: true, updatedAt: true,
          items: { take: 1, orderBy: { id: 'asc' }, select: { description: true } } } },
    },
  });
  if (!customer) throw new NotFoundException('Pelanggan tidak ditemukan.');
  const { view } = await inventory(tx, businessId, id, new Date());
  const active = view.links.filter(link => link.state === 'active');
  // Only resume schedules that this archive paused. Legacy archives may
  // still have active templates, but never reactivate them implicitly.
  const audit = customer.deletedAt && await tx.auditLog.findFirst({
    where: { businessId, resource: 'customer', resourceId: id, action: 'archive', createdAt: customer.deletedAt },
    select: { changes: true }, orderBy: { id: 'desc' },
  });
  const paused = new Set<string>(audit?.changes ? JSON.parse(audit.changes).pausedIds : []);
  const schedules = customer.recurringInvoices.map(row => ({
    id: row.id, nextDueDate: jakartaDateKey(row.nextDueDate), frequency: row.frequency, isActive: row.isActive,
    resumable: !!customer.deletedAt && (row.isActive || paused.has(row.id)), label: row.items[0]?.description ?? customer.name,
  }));
  const review = { name: customer.name, archived: !!customer.deletedAt, balances: balances(customer.invoices),
    activeLinks: active.length, statementActive: active.some(link => link.kind === 'statement'), schedules };
  const version = createHash('sha256').update(JSON.stringify([businessId, id, customer.updatedAt, customer.deletedAt,
    review, view.version, customer.recurringInvoices.map(row => row.updatedAt),
    customer.invoices.map(row => [row.id, row.status, getInvoiceBalance(row)])],
  (_, value) => typeof value === 'bigint' ? value.toString() : value)).digest('hex');
  return { ...review, version };
}

export async function changeArchive(tx: Tx, businessId: string, userId: string, id: string,
  input: ArchiveCustomerDto | RestoreCustomerDto | undefined) {
  const review = await archivePreview(tx, businessId, id);
  const restore = input && 'resumeIds' in input;
  if (review.archived !== !!restore || (input && input.expectedVersion !== review.version)) {
    throw new ConflictException('Data pelanggan berubah. Muat ulang dan periksa kembali.');
  }
  const now = new Date();
  const scope = { businessId, customerId: id };
  const pausedIds = review.schedules.filter(row => row.isActive).map(row => row.id);
  const resumeIds = restore ? input.resumeIds : [];
  const eligible = new Set(review.schedules.filter(row => row.resumable).map(row => row.id));
  if (resumeIds.some(key => !eligible.has(key))) throw new BadRequestException('Periksa jadwal yang dipilih.');
  // The legacy DELETE route retains the safe defaults used by the new form.
  const revokeLinks = !input || ('revokeLinks' in input && input.revokeLinks);
  if (revokeLinks) await revokeAll(tx, businessId, id, now);
  await tx.customerStatementLink.deleteMany({ where: { customerId: id, customer: { businessId } } });
  await tx.recurringInvoice.updateMany({ where: { ...scope, isActive: true }, data: { isActive: false } });
  if (resumeIds.length) await tx.recurringInvoice.updateMany({
    where: { ...scope, id: { in: resumeIds } }, data: { isActive: true },
  });
  await tx.customer.update({ where: { id, businessId }, data: { deletedAt: restore ? null : now } });
  await tx.auditLog.create({ data: { businessId, userId, resource: 'customer', resourceId: id, createdAt: now,
    action: restore ? 'restore' : 'archive', changes: JSON.stringify(restore ? { resumeIds } : { pausedIds, revokeLinks }) } });
  return { success: true };
}
