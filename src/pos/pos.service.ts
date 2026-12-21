import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { assertCashAccount } from '../payments/cash-account';
import { carryingValue, moveStock } from '../products/stock-ledger';
import { assignBarcode, BarcodeInput, findProducts } from './barcode';
import { minorAmount, prepareSale, SaleInput, saleView } from './sale';
import { shiftView, tenderFields } from './shift';

const saleFields = { items: true, returns: { select: { total: true } } } as const;
const drawerRefunds = (businessId: string) => ({
  where: { businessId, paymentMethod: 'cash' as const }, select: { total: true },
});

function saleRequest(businessId: string, requestId: string) {
  if (!isUUID(requestId)) throw new BadRequestException('Referensi transaksi tidak valid.');
  return 'pos:' + businessId + ':' + requestId.toLowerCase();
}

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
      const session = await tx.pOSSession.create({ data: {
        businessId, cashierId: dto.cashierId, cashierName: dto.cashierName.trim(), openingCash,
        currencyCode: owner.defaultCurrency.code, currencyMinorUnit: owner.defaultCurrency.minorUnit,
      } });
      return { ...shiftView(session, []), transactions: [] };
    });
  }

  async closeSession(businessId: string, sessionId: string, closingCash?: number, expectedTotalTx?: number, expectedVersion?: string) {
    const cash = closingCash === undefined ? null : minorAmount(closingCash);
    if (expectedTotalTx !== undefined && (!Number.isSafeInteger(expectedTotalTx) || expectedTotalTx < 0)) {
      throw new BadRequestException('Periksa jumlah transaksi sif.');
    }
    return this.prisma.$transaction(async tx => {
      const result = await tx.pOSSession.findFirst({
        where: { id: sessionId, businessId },
        include: { refunds: drawerRefunds(businessId), transactions: { where: { businessId }, select: tenderFields } },
      });
      if (!result) throw new NotFoundException('Sif tidak ditemukan.');
      const { transactions, refunds, ...session } = result;
      const view = shiftView(session, transactions, refunds);
      if ((expectedTotalTx !== undefined && expectedTotalTx !== view.totalTx) ||
          (expectedVersion !== undefined && expectedVersion !== view.shiftVersion)) {
        throw new ConflictException('Transaksi berubah. Periksa kembali rekap sif.');
      }
      if (session.closedAt) {
        if (expectedTotalTx !== undefined && session.closingCash === cash) return view;
        throw new ConflictException('Sif ini sudah ditutup. Periksa riwayat sif.');
      }
      const totalSales = transactions.reduce((sum, sale) => sum + (sale.voidedAt ? 0n : sale.total), 0n);
      const updated = await tx.pOSSession.update({
        where: { id: sessionId, businessId },
        data: { closedAt: new Date(), closingCash: cash, totalSales, totalTx: view.totalTx },
      });
      return shiftView(updated, transactions, refunds);
    });
  }

  async getActiveSession(businessId: string, cashierId: string) {
    const session = await this.prisma.pOSSession.findFirst({
      where: { businessId, cashierId, closedAt: null },
      include: { refunds: drawerRefunds(businessId), transactions: { where: { businessId }, include: saleFields, orderBy: { createdAt: 'desc' } } },
    });
    if (!session) throw new NotFoundException('No active session');
    const { transactions, refunds, ...shift } = session;
    return {
      ...shiftView(shift, transactions, refunds),
      transactions: transactions.map(saleView),
    };
  }

  async getSessions(businessId: string, query: { page?: number; limit?: number } = {}) {
    const { page = 1, limit = 20 } = query;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || page < 1 || limit < 1 ||
        limit > 100 || (page - 1) * limit > 2147483647) {
      throw new BadRequestException('Halaman sesi kasir tidak valid.');
    }
    const [data, total] = await this.prisma.$transaction([
      this.prisma.pOSSession.findMany({
        where: { businessId },
        orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: { refunds: drawerRefunds(businessId), transactions: { where: { businessId }, select: tenderFields } },
      }),
      this.prisma.pOSSession.count({ where: { businessId } }),
    ]);

    return {
      data: data.map(({ transactions, refunds, ...session }) => ({
        ...shiftView(session, transactions, refunds), _count: { transactions: transactions.length },
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ======================== TRANSACTIONS ========================

  async getRequest(businessId: string, requestId: string) {
    const id = saleRequest(businessId, requestId);
    const prior = await this.prisma.auditLog.findFirst({
      where: { id, businessId, resource: 'pos-transaction', action: 'create' }, select: { resourceId: true },
    });
    if (!prior) return { status: 'missing' as const };
    const ticket = await this.prisma.pOSTransaction.findFirst({
      where: { id: prior.resourceId, businessId, session: { businessId } }, include: saleFields,
    });
    if (!ticket) throw new ConflictException('Transaksi kasir sebelumnya tidak ditemukan.');
    return { status: 'saved' as const, sale: saleView(ticket) };
  }

  async createTransaction(businessId: string, sessionId: string, dto: SaleInput) {
    const request = saleRequest(businessId, dto?.requestId);
    return this.prisma.$transaction(async tx => {
      // A connection may drop just before the cashier closes the session.
      const prior = await tx.auditLog.findUnique({ where: { id: request } });
      if (prior) {
        const existing = await tx.pOSTransaction.findFirst({
          where: { id: prior.resourceId, businessId, sessionId }, include: saleFields,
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
        data: { ...data, taxPercent: dto.taxPercent ?? 0, businessId, receiptNumber, createdAt, currencyCode, currencyMinorUnit, items: { create: items } },
        include: saleFields,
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

  async searchReceipts(businessId: string, q: string) {
    if (typeof q !== 'string' || !q.trim() || q.length > 80 || !/^[a-z0-9-]+$/i.test(q.trim())) {
      throw new BadRequestException('Masukkan nomor struk atau sebagian nomornya.');
    }
    return (await this.prisma.pOSTransaction.findMany({
      where: { businessId, session: { businessId }, receiptNumber: { contains: q.trim().toUpperCase() } },
      include: saleFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50,
    })).map(saleView);
  }

  async getTransactions(businessId: string, sessionId: string) {
    const txs = await this.prisma.pOSTransaction.findMany({
      where: { businessId, sessionId },
      include: saleFields,
      orderBy: { createdAt: 'desc' },
    });

    return txs.map(saleView);
  }

  async searchProducts(businessId: string, q: string) {
    return this.prisma.$transaction(tx => findProducts(tx, businessId, q));
  }

  async setBarcode(businessId: string, userId: string, productId: string, input: BarcodeInput) {
    return this.prisma.$transaction(tx => assignBarcode(tx, businessId, userId, productId, input));
  }
}
