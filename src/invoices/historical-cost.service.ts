import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { assertPeriodOpen } from '../common/period-lock';
import { documentAmount } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { cashProfit, profitScope } from '../reports/cash-profit';
import { catalogCurrency } from '../reports/report-currency';
import { reportDateRange, reportEndExclusive } from '../reports/report-period';
import { HistoricalCostQuery, PreviewHistoricalCostDto, SaveHistoricalCostDto } from './historical-cost.dto';
import { costAt, CostedInvoice, historicalCostResource, invoiceCreditSelect, invoiceMarginFigures, issuedCostSelect,
  issuedLineCost, manualCreditAmount, returnCostSelect } from './invoice-margin';
import { lineAmount } from './line-amount';
import { availablePortion, digest } from './return-allocation';

const ownership = (businessId: string, userId: string) => ({ businessId, business: { userId }, customer: { businessId } });
const baseSelect = {
  ...issuedCostSelect, invoiceNumber: true, customer: { select: { name: true } }, issueDate: true,
} as const;

async function load(tx: Prisma.TransactionClient, businessId: string, id: string, actorId: string) {
  const invoice = await tx.invoice.findFirst({
    where: { id, ...ownership(businessId, actorId) },
    select: {
      ...baseSelect, ...invoiceCreditSelect(businessId), status: true, updatedAt: true, subtotal: true, discountAmount: true,
      items: { orderBy: { id: 'asc' }, select: {
        ...issuedCostSelect.items.select, description: true, unitPrice: true, product: { select: { businessId: true, unit: true } },
      } },
      payments: { orderBy: { id: 'asc' }, select: { id: true, amount: true, date: true, currencyCode: true } },
      salesReturns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: {
        ...returnCostSelect, id: true, businessId: true,
        items: { orderBy: { id: 'asc' }, select: { ...returnCostSelect.items.select, id: true, qty: true } },
      } },
    },
  });
  if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
  if (invoice.status === 'draft') throw new ConflictException('Terbitkan faktur terlebih dahulu.');
  if (invoice.items.some(item => item.issuedCost && item.issuedCost.invoiceId !== id) ||
      invoice.salesReturns.some(row => row.businessId !== businessId || row.currencyCode !== invoice.currencyCode)) {
    throw new ConflictException('Periksa riwayat biaya dan retur faktur ini.');
  }
  // The original fill event is the evidence that a line was entered by hand.
  // This also covers entries made in v1.23, before corrections were supported.
  const logs = await tx.auditLog.findMany({
    where: { businessId, resource: historicalCostResource, resourceId: id },
    select: { id: true, createdAt: true, user: { select: { email: true } }, changes: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const manual = new Set<string>();
  const history = logs.map(log => {
    const { reason, items, currencyCode, currencyMinorUnit, correction } = JSON.parse(log.changes!);
    if (!correction && currencyCode === invoice.currencyCode && currencyMinorUnit === invoice.currencyMinorUnit &&
        log.id.startsWith('historical-cost:' + businessId + ':')) {
      for (const item of items) manual.add(item.invoiceItemId);
    }
    return { createdAt: log.createdAt, actorName: log.user.email, reason, items, correction: correction === true };
  });
  // A free invoice recognizes cost at handover. A delivery or correction
  // after the owner opened the preview can change the affected months.
  const deliveries = invoice.total === 0n || invoice.creditNotes.length ? await tx.deliveryNoteItem.findMany({
    where: { deliveryNote: { businessId, invoiceId: id, confirmedAt: { not: null } }, invoiceItem: { invoiceId: id } },
    orderBy: { id: 'asc' },
    select: {
      id: true, invoiceItemId: true, qty: true, deliveryNote: { select: { confirmedAt: true } },
      corrections: { orderBy: { id: 'asc' }, select: { createdAt: true, actualQty: true } },
    },
  }) : [];
  // Include the audit trail so an A → B → A correction invalidates an old preview.
  const source = deliveries.length ? { ...invoice, deliveries } : invoice;
  const version = digest(logs.length ? [source, logs.map(row => row.id)] : source);
  return { ...invoice, history, version, manual, deliveries };
}

type Invoice = Awaited<ReturnType<typeof load>>;
type Summary = CostedInvoice & Pick<Invoice, 'customer' | 'invoiceNumber' | 'issueDate'>;

// A fully credited delivery can incur cost even if there was never a
// payment. Protect the first date when both conditions were true, including
// credits cancelled later, without locking an earlier shipment by itself.
function deliveryCostDates(invoice: Invoice, changed: Set<string>) {
  const covered = (at: Date) => manualCreditAmount(invoice, new Date(at.getTime() + 1)) >= invoice.total;
  const fullyCredited = invoice.creditNotes.map(note => note.appliedAt ?? note.issueDate)
    .filter(covered).sort((a, b) => a.getTime() - b.getTime());
  return invoice.deliveries.flatMap(item => {
    const shipped = item.deliveryNote.confirmedAt;
    if (!item.invoiceItemId || !changed.has(item.invoiceItemId) || !shipped) return [];
    if (!invoice.total) return [shipped, ...item.corrections.map(c => c.createdAt)];
    const first = covered(shipped) ? shipped : fullyCredited.find(date => date > shipped);
    if (!first || item.corrections.some(c => c.createdAt <= first && c.actualQty.isZero())) return [];
    return [first];
  });
}

function summary(invoice: Summary, missingCostCount: number, endExclusive?: Date) {
  return {
    id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name, issueDate: invoice.issueDate,
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit, itemCount: invoice.items.length,
    missingCostCount, returnCount: invoice.salesReturns.filter(row => !row.reversedAt || (endExclusive && row.reversedAt >= endExclusive)).length,
  };
}

function figures(invoice: Invoice) {
  const { netSales, totalCost, grossProfit, marginPercent, cost } = invoiceMarginFigures(invoice);
  return {
    netSales: documentAmount(netSales), totalCost: documentAmount(totalCost), grossProfit: documentAmount(grossProfit),
    marginPercent, missingCostCount: cost.missing,
  };
}

// A first entry can only fill an unknown or mismatched cost.
function editable(invoice: Invoice, item: Invoice['items'][number]) {
  const cost = item.issuedCost;
  return !cost || cost.currencyCode !== invoice.currencyCode || (cost.unitCost === null && cost.lineCost === null);
}

function correctable(invoice: Invoice, item: Invoice['items'][number]) {
  return invoice.manual.has(item.id) && !editable(invoice, item) &&
    item.issuedCost?.unitCost != null && issuedLineCost(invoice, item) !== null;
}

// Work on a fresh query result. Only save() persists the plan, in one transaction.
function plan(invoice: Invoice, dto: PreviewHistoricalCostDto) {
  if (invoice.version !== dto.expectedVersion) throw new ConflictException('Faktur berubah. Muat ulang sebelum mengisi HPP.');
  if (dto.correction !== undefined && typeof dto.correction !== 'boolean') {
    throw new BadRequestException('Periksa pilihan koreksi HPP.');
  }
  if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 250 ||
      new Set(dto.items.map(row => row?.invoiceItemId)).size !== dto.items.length) {
    throw new BadRequestException('Isi 1 sampai 250 baris HPP tanpa duplikasi.');
  }
  const before = figures(invoice);
  const lines = new Map(invoice.items.map(item => [item.id, item]));
  const changes = dto.items.map(row => {
    const item = lines.get(row?.invoiceItemId);
    if (!item || !Number.isSafeInteger(row.unitCost) || row.unitCost < 0 || !item.qty.gt(0)) {
      throw new BadRequestException('Periksa baris dan nominal HPP.');
    }
    if (dto.correction) {
      if (!correctable(invoice, item)) throw new ConflictException('Hanya HPP yang diisi manual yang dapat dikoreksi.');
      if (item.issuedCost!.unitCost === BigInt(row.unitCost)) throw new BadRequestException('Masukkan harga pokok yang berbeda.');
    } else if (!editable(invoice, item)) {
      throw new ConflictException('HPP sudah terisi. Muat ulang untuk meninjau harga pokok.');
    }
    const previous = item.issuedCost;
    const lineCost = lineAmount(item.qty, row.unitCost);
    item.issuedCost = {
      invoiceId: invoice.id, currencyCode: invoice.currencyCode, unitCost: BigInt(row.unitCost), lineCost: lineCost.toString(),
    };
    return {
      invoiceItemId: item.id, description: item.description, unitCost: row.unitCost, lineCost: documentAmount(lineCost),
      previous: previous && { currencyCode: previous.currencyCode, lineCost: previous.lineCost, unitCost: previous.unitCost?.toString() ?? null },
    };
  });
  invoice.costSnapshot = { invoiceId: invoice.id };

  // Replay every original and replacement document. Keep the original's
  // costs for older periods but free its quantity before pricing a replacement.
  const changedIds = new Set(changes.map(change => change.invoiceItemId));
  type Allocation = { documentId: string; until: Date | null; qty: Prisma.Decimal; amount: bigint };
  const allocated = new Map<string, Allocation[]>();
  const returns: { id: string; costAmount: string }[] = [];
  for (const document of invoice.salesReturns) {
    for (const row of document.items) {
      if (!changedIds.has(row.invoiceItemId)) continue;
      const item = lines.get(row.invoiceItemId)!;
      const active = (allocated.get(item.id) ?? []).filter(previous =>
        previous.documentId === document.id || !previous.until || previous.until > document.createdAt);
      const start = active.reduce((total, part) => total.plus(part.qty), new Prisma.Decimal(0));
      const used = active.reduce((total, part) => total + part.amount, 0n);
      if (!row.qty.gt(0) || start.plus(row.qty).gt(item.qty)) throw new ConflictException('Periksa jumlah retur faktur ini.');
      const amount = availablePortion(BigInt(item.issuedCost!.lineCost!), used, start, row.qty, item.qty);
      row.costAmount = amount.toString();
      returns.push({ id: row.id, costAmount: row.costAmount });
      active.push({ documentId: document.id, until: document.reversedAt, amount, qty: row.qty });
      allocated.set(item.id, active);
    }
  }
  return { result: { before, after: figures(invoice) }, changes, returns };
}

@Injectable()
export class HistoricalCostService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService) {}

  async list(businessId: string, actorId: string, options: HistoricalCostQuery = {}) {
    const { page = 1, limit = 30, from, to } = options;
    const { currencyCode } = await catalogCurrency(this.db, businessId, options.currencyCode);
    const date = reportDateRange(from, to);
    const activity = profitScope(businessId, currencyCode, date);
    const endExclusive = reportEndExclusive(date);
    const period = from || to;
    const rows = await this.db.invoice.findMany({
      where: {
        ...ownership(businessId, actorId), currencyCode, status: { not: 'draft' },
        ...(period && activity.where),
      },
      select: { ...baseSelect, ...activity.select },
      orderBy: [{ issueDate: 'desc' }, { id: 'desc' }],
    });
    const missing = rows.flatMap(invoice => {
      // The period filter must match the report, including refund-only months
      // and overpayments that do not change recognized revenue.
      if (period) {
        const report = cashProfit([invoice], [], invoice.currencyMinorUnit, date.gte, endExclusive);
        return report.missingInvoiceCount ? [summary(invoice, report.missingCostCount, endExclusive)] : [];
      }
      const cost = costAt(invoice);
      return cost.incomplete ? [summary(invoice, cost.missing)] : [];
    });
    return { invoices: missing.slice((page - 1) * limit, page * limit), page, total: missing.length, totalPages: Math.ceil(missing.length / limit) };
  }

  async detail(businessId: string, id: string, actorId: string) {
    return this.db.$transaction(async tx => {
      const invoice = await load(tx, businessId, id, actorId);
      const before = figures(invoice);
      return {
        ...summary(invoice, before.missingCostCount), version: invoice.version, before,
        items: invoice.items.map(item => {
          const lineCost = issuedLineCost(invoice, item);
          return {
            invoiceItemId: item.id, description: item.description, qty: item.qty.toNumber(),
            unit: item.product?.businessId === businessId ? item.product.unit : null, unitPrice: documentAmount(item.unitPrice),
            missing: editable(invoice, item), correctable: correctable(invoice, item),
            lineCost: lineCost === null ? null : documentAmount(lineCost),
            unitCost: lineCost !== null && item.issuedCost?.unitCost != null ? documentAmount(item.issuedCost.unitCost) : null,
          };
        }),
        history: invoice.history,
      };
    });
  }

  async preview(businessId: string, id: string, actorId: string, dto: PreviewHistoricalCostDto) {
    return this.db.$transaction(async tx => plan(await load(tx, businessId, id, actorId), dto).result);
  }

  async save(businessId: string, id: string, actorId: string, dto: SaveHistoricalCostDto) {
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (!reason || reason.length > 300 || !isUUID(dto.requestId, '4')) {
      throw new BadRequestException('Periksa referensi dan alasan pengisian HPP.');
    }
    const request = 'historical-cost:' + businessId + ':' + dto.requestId.toLowerCase();
    // Retain the request hash of older clients retrying a first entry.
    const payloadHash = digest([actorId, id, dto.expectedVersion, reason, dto.items, ...(dto.correction ? ['correction'] : [])]);
    return this.db.$transaction(async tx => {
      const invoice = await load(tx, businessId, id, actorId);
      const previous = await tx.auditLog.findUnique({ where: { id: request } });
      if (previous) {
        const data = JSON.parse(previous.changes || '{}');
        if (previous.businessId !== businessId || previous.userId !== actorId || previous.resource !== historicalCostResource ||
            previous.resourceId !== id || data.payloadHash !== payloadHash) {
          throw new ConflictException('Referensi pengisian HPP sudah digunakan.');
        }
        return data.result as ReturnType<typeof plan>['result'];
      }
      const needsSnapshot = !invoice.costSnapshot;
      const { result, changes, returns } = plan(invoice, dto);
      // Only confirmed quantities affect free goods. Other lines on the
      // same invoice can still be completed if their periods are open.
      const changed = new Set(changes.map(row => row.invoiceItemId));
      const affectedReturns = invoice.total === 0n
        ? invoice.salesReturns.filter(row => row.items.some(item => changed.has(item.invoiceItemId)))
        : invoice.salesReturns;
      await assertPeriodOpen(tx, businessId, ...invoice.payments.map(p => p.date),
        ...deliveryCostDates(invoice, changed),
        ...affectedReturns.flatMap(r => [r.createdAt, r.reversedAt]));
      if (needsSnapshot) await tx.invoiceCostSnapshot.create({ data: { invoiceId: id } });
      for (const change of changes) {
        const values = { currencyCode: invoice.currencyCode, unitCost: BigInt(change.unitCost), lineCost: String(change.lineCost) };
        await tx.invoiceItemCost.upsert({
          where: { itemId: change.invoiceItemId },
          create: { itemId: change.invoiceItemId, invoiceId: id, ...values }, update: values,
        });
      }
      for (const row of returns) {
        await tx.salesReturnItem.update({ where: { id: row.id }, data: { costAmount: row.costAmount } });
      }
      await this.audit.log({
        id: request, businessId, userId: actorId, action: dto.correction ? 'correct' : 'update', resource: historicalCostResource, resourceId: id,
        changes: { payloadHash, reason, correction: !!dto.correction, invoiceNumber: invoice.invoiceNumber, currencyCode: invoice.currencyCode,
          currencyMinorUnit: invoice.currencyMinorUnit, items: changes, result },
      }, tx);
      return result;
    });
  }
}
