import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ExpenseCategory } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateExpenseDto, UpdateExpenseDto } from './dto';
import { documentAmount } from '../payments/payment-receipt';
import { reportCurrency } from '../reports/report-currency';
import { reportDateRange } from '../reports/report-period';

type Filters = { currencyCode?: string; categoryType?: string; from?: string; to?: string };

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
    const currencyCode = params.currencyCode === undefined ? undefined : (await reportCurrency(this.prisma, businessId, params.currencyCode)).currencyCode;
    const where = expenseWhere(businessId, { ...params, currencyCode });

    const [expenses, total] = await Promise.all([
      this.prisma.expense.findMany({
        where,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.expense.count({ where }),
    ]);

    return {
      data: expenses,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(businessId: string, id: string) {
    const expense = await this.prisma.expense.findFirst({
      where: { id, businessId },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    return expense;
  }

  async create(businessId: string, dto: CreateExpenseDto) {
    // Existing API clients submit rupiah when no currency is specified.
    const { currencyCode } = await reportCurrency(this.prisma, businessId, dto.currencyCode ?? 'IDR');
    return this.prisma.expense.create({
      data: {
        businessId,
        categoryType: dto.categoryType as 'operational' | 'material' | 'salary' | 'utilities' | 'marketing' | 'other',
        description: dto.description,
        amount: BigInt(dto.amount),
        date: new Date(dto.date),
        vendorName: dto.vendorName,
        receiptUrl: dto.receiptUrl,
        notes: dto.notes,
        currencyCode,
      },
    });
  }

  async update(businessId: string, id: string, dto: UpdateExpenseDto) {
    await this.findOne(businessId, id);
    return this.prisma.expense.update({
      where: { id },
      data: {
        ...(dto.categoryType && { categoryType: dto.categoryType as 'operational' | 'material' | 'salary' | 'utilities' | 'marketing' | 'other' }),
        ...(dto.description && { description: dto.description }),
        ...(dto.amount !== undefined && { amount: BigInt(dto.amount) }),
        ...(dto.date && { date: new Date(dto.date) }),
        ...(dto.vendorName !== undefined && { vendorName: dto.vendorName }),
        ...(dto.receiptUrl !== undefined && { receiptUrl: dto.receiptUrl }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
      },
    });
  }

  async remove(businessId: string, id: string) {
    await this.findOne(businessId, id);
    return this.prisma.expense.delete({ where: { id } });
  }

  /**
   * Get summary by category for a date range
   */
  async getSummary(businessId: string, from?: string, to?: string, requested?: string, categoryType?: string) {
    const scope = await reportCurrency(this.prisma, businessId, requested);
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
