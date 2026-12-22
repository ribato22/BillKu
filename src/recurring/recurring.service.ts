import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, RecurringFrequency } from '@prisma/client';
import { InvoicesService } from '../invoices/invoices.service';
import { documentTotals } from '../invoices/document-totals';
import { createDocumentOnce, documentAttempt } from '../common/document-request';
import { lineAmount } from '../invoices/line-amount';
import { AuditService } from '../audit/audit.service';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { setImmediate as yieldToRequests } from 'node:timers/promises';

// The current Jakarta billing day becomes eligible once its 06:00 run is due.
export function lastRecurringDay(now: Date) {
  return jakartaDay(new Date(now.getTime() - 6 * 3600000));
}

function scheduleDate(value: string | Date): Date {
  const date = new Date(value);
  if (!(typeof value === 'string' || value instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new BadRequestException('Tanggal jadwal tidak valid.');
  }
  return date;
}

function advanceSchedule(current: Date, frequency: RecurringFrequency, anchorDay: number): Date {
  if (frequency === 'weekly') return new Date(current.getTime() + 7 * 86400000);
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[frequency];
  const day = new Date(jakartaDateKey(current) + 'T00:00:00Z');
  const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + months + 1, 0));
  last.setUTCDate(Math.min(anchorDay, last.getUTCDate()));
  return new Date(current.getTime() + last.getTime() - day.getTime());
}

function ownedTemplate(businessId: string) {
  return {
    businessId,
    customer: { businessId, deletedAt: null },
    items: { every: { OR: [{ productId: null }, { product: { is: { businessId } } }] } },
  } satisfies Prisma.RecurringInvoiceWhereInput;
}

function missingRecord(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && ['P2018', 'P2025'].includes(error.code);
}

type SchedulePricing = {
  items: { qty?: number | Prisma.Decimal; unitPrice: number | bigint }[];
  taxEnabled?: boolean;
  taxRateBps?: number;
  discountType?: 'amount' | 'percent' | null;
  discountValue?: number;
};

function scheduleTotals(data: SchedulePricing) {
  const subtotal = data.items.reduce((sum, item) => sum + lineAmount(item.qty ?? 1, item.unitPrice), 0n);
  return documentTotals(Number(subtotal), data.taxEnabled ?? false, data.taxRateBps ?? 0,
    data.discountType, data.discountValue);
}

@Injectable()
export class RecurringService {
  constructor(
    private prisma: PrismaService,
    private invoicesService: InvoicesService,
    private auditService: AuditService,
  ) {}

  /**
   * List recurring invoice templates for a business
   */
  async list(businessId: string) {
    const results = await this.prisma.recurringInvoice.findMany({
      where: ownedTemplate(businessId),
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: { product: { select: { id: true, name: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return results.map((r) => this.serializeRecurring(r));
  }

  /**
   * Get a single recurring invoice
   */
  async findOne(id: string, businessId: string) {
    const recurring = await this.prisma.recurringInvoice.findFirst({
      where: { id, ...ownedTemplate(businessId) },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: { product: { select: { id: true, name: true } } },
        },
      },
    });
    if (!recurring) throw new NotFoundException('Recurring invoice tidak ditemukan');
    return this.serializeRecurring(recurring);
  }

  creationAttempt(businessId: string, key: string) {
    return documentAttempt(this.prisma, businessId, 'recurring', key);
  }

  /** Create a recurring invoice template. */
  async create(
    businessId: string,
    data: {
      clientRequestId?: string;
      customerId: string;
      frequency: RecurringFrequency;
      nextDueDate: string;
      dueDayOffset?: number;
      currencyCode?: string;
      taxEnabled?: boolean;
      taxRateBps?: number;
      discountType?: 'amount' | 'percent';
      discountValue?: number;
      items: {
        productId?: string;
        description: string;
        qty?: number;
        unitPrice: number;
      }[];
    },
    userId?: string,
  ) {
    if (!Array.isArray(data.items) || !data.items.length || data.items.some(item => !item ||
      (item.qty !== undefined && (!Number.isFinite(item.qty) || item.qty < 0.01)) ||
      !Number.isSafeInteger(item.unitPrice) || item.unitPrice < 0)) {
      throw new BadRequestException('Periksa jumlah dan harga item pada jadwal.');
    }
    scheduleTotals(data);
    const include = { customer: { select: { id: true, name: true } }, items: true } as const;
    const payload = [data.customerId, data.frequency, data.nextDueDate, data.dueDayOffset ?? 30,
      data.currencyCode, data.taxEnabled ?? false, data.taxRateBps ?? 0, data.discountType, data.discountValue ?? 0,
      data.items.map(item => [item.productId, item.description, item.qty ?? 1, item.unitPrice])];
    const result = await createDocumentOnce(this.prisma, {
      businessId, kind: 'recurring', clientRequestId: data.clientRequestId, payload,
    }, async tx => {
      const currencyCode = data.currencyCode ?? (await tx.business.findUniqueOrThrow({
        where: { id: businessId }, select: { defaultCurrencyCode: true },
      })).defaultCurrencyCode;
      if (!await tx.currency.findUnique({ where: { code: currencyCode } })) throw new BadRequestException('Unknown template currency');
      const nextDueDate = scheduleDate(data.nextDueDate);
      const created = await tx.recurringInvoice.create({
        data: {
          business: { connect: { id: businessId } },
          customer: { connect: { id: data.customerId, businessId, deletedAt: null } },
          frequency: data.frequency,
          nextDueDate,
          anchorDay: Number(jakartaDateKey(nextDueDate).slice(-2)),
          dueDayOffset: data.dueDayOffset ?? 30,
          currencyCode,
          taxEnabled: data.taxEnabled ?? false,
          taxRateBps: data.taxRateBps ?? 0,
          discountType: data.discountType,
          discountValue: data.discountValue ?? 0,
          items: {
            create: data.items.map((item) => ({
              product: item.productId ? { connect: { id: item.productId, businessId, archivedAt: null } } : undefined,
              description: item.description,
              qty: item.qty ?? 1,
              unitPrice: BigInt(item.unitPrice),
            })),
          },
        },
        include,
      });
      if (userId) await this.auditService.log({
        businessId, userId, action: 'create', resource: 'recurring-invoice', resourceId: created.id,
        changes: { frequency: data.frequency, customerId: data.customerId },
      }, tx);
      return created;
    }, (tx, id) => tx.recurringInvoice.findFirst({
      where: { id, ...ownedTemplate(businessId) }, include,
    })).catch(error => {
      if (missingRecord(error)) throw new BadRequestException('Pelanggan atau produk tidak tersedia.');
      throw error;
    });
    return this.serializeRecurring(result);
  }

  /**
   * Update a recurring invoice template
   */
  async update(
    id: string,
    businessId: string,
    data: {
      frequency?: RecurringFrequency;
      nextDueDate?: string;
      dueDayOffset?: number;
      isActive?: boolean;
      taxEnabled?: boolean;
      taxRateBps?: number;
    },
  ) {
    const updateData: any = {};
    let scheduleVersion: Date | undefined;
    if (data.frequency !== undefined) updateData.frequency = data.frequency;
    if (data.nextDueDate !== undefined) {
      const current = await this.prisma.recurringInvoice.findFirst({
        where: { id, ...ownedTemplate(businessId) }, select: { nextDueDate: true, updatedAt: true },
      });
      if (!current) throw new NotFoundException('Recurring invoice tidak ditemukan');
      const nextDueDate = scheduleDate(data.nextDueDate);
      const nextDay = jakartaDateKey(nextDueDate);
      if (nextDay !== jakartaDateKey(current.nextDueDate)) updateData.anchorDay = Number(nextDay.slice(-2));
      updateData.nextDueDate = nextDueDate;
      scheduleVersion = current.updatedAt;
    }
    if (data.dueDayOffset !== undefined) updateData.dueDayOffset = data.dueDayOffset;
    if (data.isActive !== undefined) updateData.isActive = data.isActive;
    if (data.taxEnabled !== undefined || data.taxRateBps !== undefined) {
      const current = await this.prisma.recurringInvoice.findFirst({
        where: { id, ...ownedTemplate(businessId) }, include: { items: true },
      });
      if (!current) throw new NotFoundException('Recurring invoice tidak ditemukan');
      scheduleVersion ??= current.updatedAt;
      scheduleTotals({ ...current, taxEnabled: data.taxEnabled ?? current.taxEnabled,
        taxRateBps: data.taxRateBps ?? current.taxRateBps });
      updateData.taxEnabled = data.taxEnabled;
      updateData.taxRateBps = data.taxRateBps;
    }

    const result = await this.updateOwned(id, businessId, updateData, scheduleVersion);
    return this.serializeRecurring(result);
  }

  /**
   * Delete (deactivate) a recurring invoice
   */
  async delete(id: string, businessId: string) {
    return this.updateOwned(id, businessId, { isActive: false });
  }

  /**
   * Generate a real invoice from a recurring template
   */
  async generateInvoice(id: string, businessId: string, scheduledFor?: string | Date, userId?: string, now = new Date()) {
    const recurring = await this.prisma.recurringInvoice.findFirst({
      where: { id, ...ownedTemplate(businessId) }, include: { items: true },
    });
    if (!recurring) throw new NotFoundException('Recurring invoice tidak ditemukan');
    const nextDay = jakartaDateKey(recurring.nextDueDate);
    let scheduledDay = scheduledFor === undefined ? nextDay : jakartaDateKey(scheduleDate(scheduledFor));

    // Older clients send an empty POST. A retry should not consume another future period.
    if (scheduledFor === undefined && recurring.lastGenerated &&
      (jakartaDay(recurring.lastGenerated) === jakartaDay(now) || jakartaDay(recurring.nextDueDate) > jakartaDay(now))) {
      const latest = await this.prisma.recurringInvoiceOccurrence.findFirst({
        where: { recurringInvoiceId: id }, orderBy: [{ createdAt: 'desc' }, { scheduledDay: 'desc' }], select: { scheduledDay: true },
      });
      if (latest) {
        scheduledDay = latest.scheduledDay;
      } else if (jakartaDay(recurring.lastGenerated) === jakartaDay(now)) {
        // A pre-upgrade generation has no trustworthy link to its draft.
        throw new ConflictException('Jadwal ini sudah dijalankan hari ini. Muat ulang lalu pilih periode yang dimaksud.');
      }
    }

    const period = { recurringInvoiceId: id, scheduledDay };
    const anchorDay = recurring.anchorDay ?? Number(nextDay.slice(-2));
    const invoiceId = await this.prisma.$transaction(async tx => {
      // Claim the exact version before creating a draft. A racing retry reads the winner below.
      const claimed = scheduledDay === nextDay && (await tx.recurringInvoice.updateMany({
        where: { id, ...ownedTemplate(businessId), isActive: true, nextDueDate: recurring.nextDueDate, updatedAt: recurring.updatedAt },
        data: { nextDueDate: advanceSchedule(recurring.nextDueDate, recurring.frequency, anchorDay), anchorDay, lastGenerated: now },
      })).count === 1;
      const previous = await tx.recurringInvoiceOccurrence.findUnique({
        where: { recurringInvoiceId_scheduledDay: period }, select: { invoiceId: true },
      });
      if (previous) return previous.invoiceId;
      if (!claimed) throw new ConflictException('Jadwal sudah berubah atau dinonaktifkan. Muat ulang jadwal.');

      // Backlogged drafts keep their original period. Generating ahead uses today's business date.
      const today = jakartaDateKey(now);
      const issueDate = new Date((scheduledDay < today ? scheduledDay : today) + 'T00:00:00Z');
      const invoice = await this.invoicesService.createWithinTransaction(tx, businessId, {
        customerId: recurring.customerId,
        issueDate: issueDate.toISOString(),
        dueDate: new Date(issueDate.getTime() + recurring.dueDayOffset * 86400000).toISOString(),
        currencyCode: recurring.currencyCode,
        taxEnabled: recurring.taxEnabled,
        taxRateBps: recurring.taxRateBps,
        discountType: recurring.discountType ?? undefined,
        discountValue: recurring.discountValue,
        items: recurring.items.map(item => ({
          productId: item.productId ?? undefined, description: item.description,
          qty: Number(item.qty), unitPrice: Number(item.unitPrice),
        })),
      }, undefined, 'stored');
      await tx.recurringInvoiceOccurrence.create({ data: { ...period, invoiceId: invoice.id, createdAt: now } });
      if (userId) {
        await this.auditService.log({
          businessId, userId, action: 'generate', resource: 'recurring-invoice', resourceId: id,
          changes: { generatedInvoiceId: invoice.id, scheduledDay },
        }, tx);
      }
      return invoice.id;
    });
    if (!invoiceId) throw new ConflictException('Draf untuk periode ini sudah dihapus.');
    return this.invoicesService.findOne(businessId, invoiceId);
  }

  private async updateOwned(id: string, businessId: string, data: Prisma.RecurringInvoiceUpdateInput, scheduleVersion?: Date) {
    try {
      return await this.prisma.recurringInvoice.update({
        where: { id, ...ownedTemplate(businessId), ...(scheduleVersion && { updatedAt: scheduleVersion }) }, data,
        include: { customer: { select: { id: true, name: true } }, items: true },
      });
    } catch (error) {
      if (scheduleVersion && missingRecord(error)) throw new ConflictException('Jadwal sudah berubah. Muat ulang jadwal.');
      if (missingRecord(error)) throw new NotFoundException('Recurring invoice tidak ditemukan');
      throw error;
    }
  }

  /**
   * Recover at most six overdue periods per template per wake or daily run.
   */
  async processAllDue(now = new Date()) {
    const tomorrow = jakartaDateRange(lastRecurringDay(now)).lt;
    const dueRecurring = await this.prisma.recurringInvoice.findMany({
      where: {
        isActive: true,
        customer: { deletedAt: null },
        nextDueDate: { lt: tomorrow },
      },
      select: { id: true, businessId: true, nextDueDate: true },
      orderBy: { nextDueDate: 'asc' },
    });

    const results = [];
    for (const template of dueRecurring) {
      let period = template.nextDueDate;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (results.length && results.length % 24 === 0) await yieldToRequests();
        try {
          const invoice = await this.generateInvoice(template.id, template.businessId, period, undefined, now);
          results.push({ recurringId: template.id, invoiceId: invoice.id, status: 'success' });
          if (attempt === 5) break;
          const next = await this.prisma.recurringInvoice.findFirst({
            where: { id: template.id, businessId: template.businessId, isActive: true, nextDueDate: { gt: period, lt: tomorrow } },
            select: { nextDueDate: true },
          });
          if (!next) break;
          period = next.nextDueDate;
        } catch (error) {
          results.push({ recurringId: template.id, status: 'error', error: error instanceof Error ? error.message : String(error) });
          break;
        }
      }
    }

    return results;
  }

  /**
   * Convert BigInt fields to Number for JSON serialization
   */
  private serializeRecurring(rec: any) {
    return {
      ...rec,
      ...scheduleTotals(rec),
      taxRateBps: Number(rec.taxRateBps),
      items: rec.items?.map((item: any) => ({
        ...item,
        qty: Number(item.qty),
        unitPrice: Number(item.unitPrice),
        product: item.product ? {
          ...item.product,
          price: item.product.price !== undefined ? Number(item.product.price) : undefined,
        } : undefined,
      })),
    };
  }
}
