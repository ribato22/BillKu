import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { documentAmount } from '../payments/payment-receipt';
import { assertCashAccount } from '../payments/cash-account';
import { carryingValue, moveStock } from '../products/stock-ledger';
import { minorAmount, prepareSale, SaleInput, saleView } from './sale';

@Injectable()
export class PosService {
  constructor(private prisma: PrismaService) {}

  // ======================== SESSIONS ========================

  async openSession(businessId: string, dto: { cashierId: string; cashierName: string; openingCash?: number }) {
    if (typeof dto.cashierId !== 'string' || !dto.cashierId || typeof dto.cashierName !== 'string' || !dto.cashierName.trim()) {
      throw new BadRequestException('Identitas kasir tidak valid.');
    }
    const openingCash = minorAmount(dto.openingCash ?? 0);
    return this.prisma.$transaction(async tx => {
      const owner = await tx.business.findFirst({ where: { id: businessId, userId: dto.cashierId },
        select: { defaultCurrency: { select: { code: true, minorUnit: true } } } });
      if (!owner) throw new BadRequestException('Kasir tidak terdaftar di usaha ini.');
      const active = await tx.pOSSession.findFirst({ where: { businessId, cashierId: dto.cashierId, closedAt: null } });
      if (active) throw new BadRequestException('Tutup sesi kasir sebelumnya terlebih dahulu.');
      return tx.pOSSession.create({ data: {
        businessId, cashierId: dto.cashierId, cashierName: dto.cashierName.trim(), openingCash,
        currencyCode: owner.defaultCurrency.code, currencyMinorUnit: owner.defaultCurrency.minorUnit,
      } });
    });
  }

  async closeSession(businessId: string, sessionId: string, closingCash?: number) {
    const cash = closingCash === undefined ? null : minorAmount(closingCash);
    return this.prisma.$transaction(async tx => {
      const session = await tx.pOSSession.findFirst({
        where: { id: sessionId, businessId },
        include: { transactions: { where: { businessId }, select: { total: true, paymentMethod: true } } },
      });
      if (!session) throw new NotFoundException('Session not found');
      if (session.closedAt) throw new BadRequestException('Session already closed');
      const totalSales = session.transactions.reduce((sum, sale) => sum + sale.total, 0n);
      const cashSales = session.transactions.reduce((sum, sale) => sum + (sale.paymentMethod === 'cash' ? sale.total : 0n), 0n);
      const updated = await tx.pOSSession.update({
        where: { id: sessionId, businessId },
        data: { closedAt: new Date(), closingCash: cash, totalSales, totalTx: session.transactions.length },
      });
      return {
        ...updated, openingCash: documentAmount(session.openingCash), closingCash: closingCash ?? null,
        totalSales: documentAmount(totalSales),
        difference: cash === null ? null : documentAmount(cash - session.openingCash - cashSales),
      };
    });
  }

  async getActiveSession(businessId: string, cashierId: string) {
    const session = await this.prisma.pOSSession.findFirst({
      where: { businessId, cashierId, closedAt: null },
      include: { transactions: { where: { businessId }, include: { items: true }, orderBy: { createdAt: 'desc' } } },
    });
    if (!session) throw new NotFoundException('No active session');
    return {
      ...session,
      openingCash: Number(session.openingCash),
      totalSales: Number(session.totalSales),
      transactions: session.transactions.map(saleView),
    };
  }

  async getSessions(businessId: string, query: { page?: number; limit?: number } = {}) {
    const { page = 1, limit = 20 } = query;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || page < 1 || limit < 1 ||
        limit > 100 || (page - 1) * limit > 2147483647) {
      throw new BadRequestException('Halaman sesi kasir tidak valid.');
    }
    const [data, total] = await Promise.all([
      this.prisma.pOSSession.findMany({
        where: { businessId },
        orderBy: { openedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { _count: { select: { transactions: true } } },
      }),
      this.prisma.pOSSession.count({ where: { businessId } }),
    ]);

    return {
      data: data.map((s) => ({
        ...s,
        openingCash: Number(s.openingCash),
        closingCash: s.closingCash === null ? null : documentAmount(s.closingCash),
        totalSales: documentAmount(s.totalSales),
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ======================== TRANSACTIONS ========================

  async createTransaction(businessId: string, sessionId: string, dto: SaleInput) {
    if (!isUUID(dto?.requestId)) throw new BadRequestException('Referensi transaksi tidak valid.');
    const request = 'pos:' + businessId + ':' + dto.requestId.toLowerCase();
    return this.prisma.$transaction(async tx => {
      // A connection may drop just before the cashier closes the session.
      const prior = await tx.auditLog.findUnique({ where: { id: request } });
      if (prior) {
        const existing = await tx.pOSTransaction.findFirst({
          where: { id: prior.resourceId, businessId, sessionId }, include: { items: true },
        });
        if (!existing) throw new ConflictException('Transaksi kasir sebelumnya tidak ditemukan.');
        const { payloadHash } = prepareSale(sessionId, dto, existing.currencyCode === null);
        if (prior.businessId !== businessId || JSON.parse(prior.changes || '{}').payloadHash !== payloadHash) {
          throw new ConflictException('Referensi ini sudah digunakan untuk penjualan lain.');
        }
        return saleView(existing);
      }
      const { data, items, payloadHash } = prepareSale(sessionId, dto);
      const session = await tx.pOSSession.findFirst({
        where: { id: sessionId, businessId, closedAt: null }, include: { business: { select: { userId: true } } },
      });
      if (!session || session.cashierId !== session.business.userId) throw new BadRequestException('Sesi kasir tidak aktif.');
      const { currencyCode, currencyMinorUnit } = session;
      if (!currencyCode || currencyMinorUnit === null ||
          !await tx.currency.findFirst({ where: { code: currencyCode, minorUnit: currencyMinorUnit } })) {
        throw new ConflictException('Tutup sesi lama dan buka sesi baru untuk memastikan mata uang transaksi.');
      }
      const createdAt = new Date();
      await assertPeriodOpen(tx, businessId, createdAt);
      await assertCashAccount(tx, businessId, currencyCode, createdAt, data.cashAccountId);
      const productIds = [...new Set(items.flatMap(item => item.productId ? [item.productId] : []))];
      const products = await tx.product.findMany({
        where: { businessId, archivedAt: null, id: { in: productIds } },
        select: { id: true, trackStock: true, currentStock: true, stockValue: true, unitCost: true, unitCostCurrencyCode: true },
      });
      if (products.length !== productIds.length) throw new BadRequestException('Produk tidak tersedia di usaha ini.');
      const byId = new Map(products.map(product => [product.id, product]));

      const prefix = 'RCP-' + jakartaDateKey(createdAt).replace(/-/g, '') + '-';
      const count = await tx.pOSTransaction.count({ where: { businessId, receiptNumber: { startsWith: prefix } } });
      const receiptNumber = prefix + String(count + 1).padStart(4, '0');
      const sale = await tx.pOSTransaction.create({
        data: { ...data, businessId, receiptNumber, createdAt, currencyCode, currencyMinorUnit, items: { create: items } },
        include: { items: true },
      });
      for (const item of sale.items) {
        if (!item.productId) continue;
        const product = byId.get(item.productId)!;
        let cost = product.unitCost === null ? null : product.unitCost * BigInt(item.qty);
        if (product.trackStock) {
          const updated = await moveStock(tx, {
            businessId, productId: item.productId, delta: -item.qty, kind: 'sale', createdAt,
            sourceId: item.id, reference: receiptNumber, actorId: session.cashierId,
          });
          // Each line consumes the actual carrying amount, including rounding
          // left over from an earlier line for this same product.
          const before = carryingValue(product), after = carryingValue(updated);
          cost = before === null || after === null ? null : before - after;
          byId.set(product.id, updated);
        }
        if (product.unitCostCurrencyCode === currencyCode && cost !== null) {
          await tx.pOSTransactionItem.update({ where: { id: item.id }, data: { costAmount: cost.toString() } });
        }
      }
      await tx.auditLog.create({ data: {
        id: request, businessId, userId: session.cashierId, action: 'create', resource: 'pos-transaction',
        resourceId: sale.id, changes: JSON.stringify({ receiptNumber, payloadHash }),
      } });
      return saleView(sale);
    });
  }

  async getTransactions(businessId: string, sessionId: string) {
    const txs = await this.prisma.pOSTransaction.findMany({
      where: { businessId, sessionId },
      include: { items: true },
      orderBy: { createdAt: 'desc' },
    });

    return txs.map(saleView);
  }

  async searchProducts(businessId: string, q: string) {
    const products = await this.prisma.product.findMany({
      where: {
        businessId, archivedAt: null,
        name: { contains: q },
      },
      select: { id: true, name: true, price: true, unit: true, trackStock: true, currentStock: true, lowStockAlert: true },
      take: 20,
    });
    return products.map(product => ({ ...product, price: documentAmount(product.price) }));
  }
}
