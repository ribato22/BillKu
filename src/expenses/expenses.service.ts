import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ExpenseCategory, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { assertPeriodOpen } from '../common/period-lock';
import { jakartaDay } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { CreateExpenseDto, UpdateExpenseDto } from './dto';
import { documentAmount } from '../payments/payment-receipt';
import { requireUnmatched } from '../payments/bank-record-lock';
import { assertCashAccount, assertOutsideDrawer } from '../payments/cash-account';
import { checkCashOutflow, guardCashRevision } from '../payments/cash-outflow';
import { catalogCurrency } from '../reports/report-currency';
import { reportDateRange } from '../reports/report-period';

type Filters = { currencyCode?: string; categoryType?: string; from?: string; to?: string };

async function expenseSource(tx: Prisma.TransactionClient, businessId: string, currencyCode: string,
  date: Date, id?: string | null) {
  const account = await assertCashAccount(tx, businessId, currencyCode, date, id);
  // Future expenses would bypass today's physical count until the next WIB day.
  if (account?.kind === 'cash' && jakartaDay(date) > jakartaDay(new Date())) {
    throw new BadRequestException('Pilih tanggal hari ini atau sebelumnya untuk pengeluaran tunai.');
  }
}

async function assertEditable(tx: Prisma.TransactionClient, businessId: string, id: string) {
  await requireUnmatched(tx, businessId, 'expense', id);
  if (await tx.pOSDrawerMovement.findFirst({ where: { businessId, expenseId: id }, select: { id: true } })) {
    throw new ConflictException('Pengeluaran dari laci kasir tidak dapat diubah atau dihapus secara terpisah.');
  }
  if (await tx.posBankMatch.findFirst({ where: { feeExpenseId: id, entry: { businessId } }, select: { entryId: true } })) {
    throw new ConflictException('Lepas tautan struk di Rekonsiliasi bank sebelum mengubah biaya pencairan kasir.');
  }
  if (await tx.internalTransfer.findFirst({ where: { businessId, feeExpenseId: id }, select: { id: true } })) {
    throw new ConflictException('Biaya transfer antar rekening tidak dapat diubah atau dihapus secara terpisah.');
  }
}

function expenseWhere(businessId: string, filters: Filters) {
  const categoryType = filters.categoryType as ExpenseCategory | undefined;
  if (categoryType && !Object.values(ExpenseCategory).includes(categoryType)) throw new BadRequestException('Kategori pengeluaran tidak valid.');
  return { businessId, currencyCode: filters.currencyCode, categoryType, date: reportDateRange(filters.from, filters.to) };
}

@Injectable()
export class ExpensesService {
  constructor(private prisma: PrismaService) {}

  async findAll(
    businessId: string,
    params: Filters & { page?: number; limit?: number } = {},
  ) {
    const page = Number(params.page ?? 1);
    const limit = Number(params.limit ?? 50);
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip) || !Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || page < 1 || limit < 1) {
      throw new BadRequestException('Halaman pengeluaran tidak valid.');
    }
    const currencyCode = params.currencyCode === undefined ? undefined : (await catalogCurrency(this.prisma, businessId, params.currencyCode)).currencyCode;
    const where = expenseWhere(businessId, { ...params, currencyCode });

    const [expenses, total] = await Promise.all([
      this.prisma.expense.findMany({
        where,
        include: { drawerMovement: { select: { id: true } } },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.expense.count({ where }),
    ]);

    return {
      data: expenses.map(({ drawerMovement, ...expense }) => ({ ...expense, ...(drawerMovement && { drawerLinked: true }) })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(businessId: string, id: string, tx: Prisma.TransactionClient = this.prisma) {
    const expense = await tx.expense.findFirst({
      where: { id, businessId },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    return expense;
  }

  async findRequest(businessId: string, key: string) {
    const request = await this.prisma.expenseCreateRequest.findUnique({
      where: { businessId_idempotencyKey: { businessId, idempotencyKey: key.toLowerCase() } },
      select: { expenseId: true },
    });
    if (!request) return { status: 'missing', expenseId: null };
    // Deletion clears the foreign key but keeps the request reserved against replay.
    return { status: request.expenseId ? 'saved' : 'deleted', expenseId: request.expenseId };
  }

  async create(businessId: string, dto: CreateExpenseDto, recordedBy?: string) {
    // Existing API clients submit rupiah when no currency is specified.
    const { currencyCode } = await catalogCurrency(this.prisma, businessId, dto.currencyCode ?? 'IDR');
    const date = new Date(dto.date);
    const key = dto.idempotencyKey?.toLowerCase();
    // An edit to the saved row must not change the identity of the original request.
    const payloadHash = key && createHash('sha256').update(JSON.stringify([
      dto.categoryType, dto.description, dto.amount, currencyCode, date.toISOString(),
      dto.vendorName ?? null, dto.receiptUrl ?? null, dto.notes ?? null,
      // Preserve the original hash for queued requests created before account selection.
      ...(dto.cashAccountId == null ? [] : [dto.cashAccountId]),
    ])).digest('hex');
    const replay = async (tx: Prisma.TransactionClient) => {
      if (!key) return null;
      const request = await tx.expenseCreateRequest.findUnique({
        where: { businessId_idempotencyKey: { businessId, idempotencyKey: key } }, include: { expense: true },
      });
      if (!request) return null;
      if (request.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah dipakai untuk pengeluaran yang berbeda.');
      if (!request.expense) throw new ConflictException('Pengeluaran dari permintaan ini sudah dihapus.');
      return request.expense;
    };
    try {
      return await this.prisma.$transaction(async tx => {
        const previous = await replay(tx);
        if (previous) return previous;
        await assertPeriodOpen(tx, businessId, date);
        await expenseSource(tx, businessId, currencyCode, date, dto.cashAccountId);
        await checkCashOutflow(tx, businessId, dto.cashAccountId, BigInt(dto.amount));
        const expense = await tx.expense.create({ data: {
          businessId, categoryType: dto.categoryType as ExpenseCategory, description: dto.description,
          amount: BigInt(dto.amount), date, vendorName: dto.vendorName, receiptUrl: dto.receiptUrl,
          notes: dto.notes, currencyCode, cashAccountId: dto.cashAccountId,
        } });
        if (key && payloadHash) {
          await tx.expenseCreateRequest.create({ data: { businessId, idempotencyKey: key, payloadHash, expenseId: expense.id } });
        }
        if (recordedBy) await tx.auditLog.create({ data: {
          businessId, userId: recordedBy, action: 'create', resource: 'expense', resourceId: expense.id,
          changes: JSON.stringify({ description: dto.description, amount: dto.amount, currencyCode, cashAccountId: dto.cashAccountId }),
        } });
        return expense;
      });
    } catch (error) {
      if (!key || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const previous = await replay(this.prisma);
      if (!previous) throw error;
      return previous;
    }
  }

  async update(businessId: string, id: string, dto: UpdateExpenseDto) {
    return this.prisma.$transaction(async tx => {
      const expense = await this.findOne(businessId, id, tx);
      const date = dto.date ? new Date(dto.date) : undefined;
      await assertPeriodOpen(tx, businessId, expense.date, date);
      await assertEditable(tx, businessId, id);
      const cashAccountId = dto.cashAccountId === undefined ? expense.cashAccountId : dto.cashAccountId;
      await expenseSource(tx, businessId, expense.currencyCode, date ?? expense.date, cashAccountId);
      if (expense.cashAccountId !== cashAccountId) {
        throw new ConflictException('Gunakan Buku kas untuk memilih atau mengoreksi rekening pengeluaran.');
      }
      const verify = await guardCashRevision(tx, businessId, cashAccountId);
      const updated = await tx.expense.update({ where: { id }, data: {
        cashAccountId,
        ...(dto.categoryType && { categoryType: dto.categoryType as 'operational' | 'material' | 'salary' | 'utilities' | 'marketing' | 'other' }),
        ...(dto.description && { description: dto.description }),
        ...(dto.amount !== undefined && { amount: BigInt(dto.amount) }),
        ...(date && { date }),
        ...(dto.vendorName !== undefined && { vendorName: dto.vendorName }),
        ...(dto.receiptUrl !== undefined && { receiptUrl: dto.receiptUrl }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
      } });
      await verify();
      return updated;
    });
  }

  async remove(businessId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      const expense = await this.findOne(businessId, id, tx);
      await assertPeriodOpen(tx, businessId, expense.date);
      await assertEditable(tx, businessId, id);
      await assertOutsideDrawer(tx, businessId, expense.cashAccountId);
      return tx.expense.delete({ where: { id } });
    });
  }

  /**
   * Get summary by category for a date range
   */
  async getSummary(businessId: string, from?: string, to?: string, requested?: string, categoryType?: string) {
    const scope = await catalogCurrency(this.prisma, businessId, requested);
    const where = expenseWhere(businessId, { currencyCode: scope.currencyCode, categoryType, from, to });
    const expenses = await this.prisma.expense.groupBy({
      by: ['categoryType'],
      where,
      _sum: { amount: true },
      _count: true,
    });

    const total = expenses.reduce(
      (sum, e) => sum + (e._sum.amount ?? 0n),
      0n,
    );

    return {
      ...scope,
      categories: expenses.map((e) => ({
        category: e.categoryType,
        total: documentAmount(e._sum.amount ?? 0n),
        count: e._count,
      })),
      grandTotal: documentAmount(total),
      transactionCount: expenses.reduce((count, row) => count + row._count, 0),
    };
  }
}
