import { Injectable, NotFoundException, BadRequestException, ConflictException, GoneException } from '@nestjs/common';
import { Prisma, Product } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { AdjustStockDto, CreateProductDto, StockCountDto, UpdateProductDto } from './dto';
import { carryingValue, moveStock, recordOpening, recordTracking, trackingMarkers } from './stock-ledger';
import { documentAmount } from '../payments/payment-receipt';

function serializeProduct(product: Product) {
  return {
    ...product,
    stockValue: carryingValue(product)?.toString() ?? null,
    price: Number(product.price),
    unitCost: product.unitCost === null ? null : Number(product.unitCost),
  };
}

function stockRequest(tx: Prisma.TransactionClient, businessId: string, sourceId: string) {
  return tx.stockMovement.findFirst({
    where: { businessId, sourceId, kind: { in: ['count', 'adjustment'] } },
    select: { productId: true, actorId: true, kind: true, previousStock: true, currentStock: true, delta: true, reason: true },
  });
}

async function unitCostFields(
  tx: Prisma.TransactionClient, businessId: string, data: Pick<UpdateProductDto, 'unitCost' | 'unitCostCurrencyCode'>,
) {
  if (data.unitCost === undefined) {
    if (data.unitCostCurrencyCode != null) throw new BadRequestException('Sertakan harga perolehan saat mengubah mata uangnya.');
    return {};
  }
  if (data.unitCost === null) return { unitCost: null, unitCostCurrencyCode: null };
  let currencyCode = data.unitCostCurrencyCode;
  if (currencyCode == null) {
    const business = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { defaultCurrencyCode: true } });
    currencyCode = business.defaultCurrencyCode;
  } else if (!await tx.currency.findUnique({ where: { code: currencyCode }, select: { code: true } })) {
    throw new BadRequestException('Mata uang harga perolehan tidak dikenal.');
  }
  return { unitCost: BigInt(data.unitCost), unitCostCurrencyCode: currencyCode };
}

@Injectable()
export class ProductsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /**
   * List products for a business with pagination
   */
  async findAll(
    businessId: string,
    options: { page?: number; pageSize?: number; search?: string; lowStock?: boolean } = {},
  ) {
    const { page = 1, pageSize = 20, search, lowStock } = options;
    const skip = (page - 1) * pageSize;

    const where: Record<string, unknown> = { businessId };
    if (search) {
      where.name = { contains: search };
    }

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.product.count({ where }),
    ]);

    let result = products.map((p) => ({
      ...serializeProduct(p),
      isLowStock: p.trackStock && p.lowStockAlert ? p.currentStock <= p.lowStockAlert : false,
    }));

    // Filter low stock items only
    if (lowStock) {
      result = result.filter((p) => p.isLowStock);
    }

    return {
      data: result,
      meta: { page, pageSize, total },
    };
  }

  /**
   * Get product by ID
   */
  async findOne(businessId: string, id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, businessId },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    return {
      ...serializeProduct(product),
      isLowStock: product.trackStock && product.lowStockAlert
        ? product.currentStock <= product.lowStockAlert
        : false,
    };
  }

  /**
   * Create a new product
   */
  async create(businessId: string, userId: string, data: CreateProductDto) {
    const id = data.offlineId ? `offline:${businessId}:${data.offlineId.toLowerCase()}` : undefined;
    try {
      const product = await this.prisma.$transaction(async tx => {
        const row = await tx.product.create({ data: {
          id, businessId, name: data.name, price: BigInt(data.price), unit: data.unit || 'pcs',
          ...await unitCostFields(tx, businessId, data),
          trackStock: data.trackStock ?? false, currentStock: data.currentStock ?? 0,
          lowStockAlert: data.lowStockAlert || null,
        } });
        await recordOpening(tx, row, userId);
        // Retain the creation identity in the audit log even if the product is later deleted.
        await this.audit.log({ id, businessId, userId, action: 'create', resource: 'product',
          resourceId: row.id, changes: { name: data.name, price: data.price, unitCost: data.unitCost, unitCostCurrencyCode: row.unitCostCurrencyCode } }, tx);
        return row;
      });
      return serializeProduct(product);
    } catch (error) {
      if (!id || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const existing = await this.prisma.product.findFirst({ where: { id, businessId } });
      if (!existing) throw new GoneException('Produk ini sudah dihapus.');
      return serializeProduct(existing);
    }
  }

  /**
   * Update a product
   */
  async update(businessId: string, id: string, data: UpdateProductDto, actorId?: string) {
    const product = await this.prisma.$transaction(async tx => {
      const existing = await tx.product.findFirst({ where: { id, businessId } });
      if (!existing) throw new NotFoundException('Product not found');
      const cost = await unitCostFields(tx, businessId, data);
      const revalue = cost.unitCost !== undefined &&
        (cost.unitCost !== existing.unitCost || cost.unitCostCurrencyCode !== existing.unitCostCurrencyCode);
      const delta = (data.currentStock ?? existing.currentStock) - existing.currentStock;
      if (existing.trackStock && delta) {
        throw new ConflictException('Ubah jumlah melalui kartu stok agar data terbaru tidak tertimpa.');
      }
      if (revalue || delta || (data.trackStock && !existing.trackStock)) {
        await moveStock(tx, {
          businessId, productId: id, delta, actorId, kind: revalue ? 'cost' : 'edit',
          override: revalue ? { unitCost: cost.unitCost!, unitCostCurrencyCode: cost.unitCostCurrencyCode! } : undefined,
        });
      }
      const updated = await tx.product.update({
        where: { id, businessId },
        data: {
          name: data.name,
          price: data.price !== undefined ? BigInt(data.price) : undefined,
          unit: data.unit,
          trackStock: data.trackStock,
          lowStockAlert: data.lowStockAlert,
        },
      });
      if (updated.trackStock !== existing.trackStock) await recordTracking(tx, updated, updated.trackStock, actorId);
      return updated;
    });
    return serializeProduct(product);
  }

  async findStockRequest(businessId: string, productId: string, actorId: string, key: string) {
    return this.prisma.$transaction(async tx => {
      // Stock history survives deletion. Only reveal the original result for
      // a product that still belongs to this owner, even after later movements.
      const product = await tx.product.findFirst({
        where: { id: productId, businessId, business: { userId: actorId } }, select: { id: true },
      });
      if (!product) return { status: 'deleted', productId };
      const prior = await stockRequest(tx, businessId, key.toLowerCase());
      if (!prior) return { status: 'missing', productId };
      if (prior.productId !== productId || prior.actorId !== actorId) {
        throw new ConflictException('Referensi stok sudah dipakai untuk perubahan lain.');
      }
      const { kind, previousStock, currentStock, delta } = prior;
      return { status: 'saved', productId, kind, previousStock, currentStock, delta };
    });
  }

  async changeStock(businessId: string, id: string, actorId: string, dto: AdjustStockDto | StockCountDto) {
    const isCount = 'actualStock' in dto;
    const kind = isCount ? 'count' : 'adjustment';
    const sourceId = dto.requestId?.toLowerCase();
    const reason = dto.reason?.trim() || undefined;
    if (isCount ? !reason || !sourceId : !dto.adjustment) throw new BadRequestException('Periksa jumlah dan alasan perubahan stok.');
    return this.prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id, businessId } });
      if (!product) throw new NotFoundException('Produk tidak ditemukan.');
      const prior = sourceId && await stockRequest(tx, businessId, sourceId);
      if (prior) {
        if (prior.kind !== kind || prior.productId !== id || prior.actorId !== actorId || prior.reason !== (reason ?? null) ||
            (dto.expectedStock !== undefined && prior.previousStock !== dto.expectedStock) ||
            (isCount ? prior.currentStock !== dto.actualStock : prior.delta !== dto.adjustment)) {
          throw new ConflictException('Referensi stok sudah dipakai untuk perubahan lain.');
        }
        return { ...serializeProduct(product), previousStock: prior.previousStock, adjustment: prior.delta, reason: prior.reason };
      }
      if (dto.expectedStock !== undefined && product.currentStock !== dto.expectedStock) {
        throw new ConflictException('Stok berubah. Muat ulang sebelum menyimpan hasil hitung.');
      }
      const delta = isCount ? dto.actualStock - product.currentStock : dto.adjustment;
      const updated = await moveStock(tx, { businessId, productId: id, delta, kind, reason, actorId, sourceId });
      await this.audit.log({ businessId, userId: actorId, resource: 'product', resourceId: id,
        action: isCount ? 'stock-count' : 'adjust-stock', changes: { previousStock: product.currentStock,
          currentStock: updated.currentStock, adjustment: delta, reason, requestId: sourceId } }, tx);
      return { ...serializeProduct(updated), previousStock: product.currentStock, adjustment: delta, reason: reason ?? null };
    });
  }

  async stockCard(businessId: string, id: string, page = 1, limit = 30) {
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || page < 1 || limit < 1 || limit > 100 ||
        (page - 1) * limit > 2147483647) throw new BadRequestException('Halaman tidak valid.');
    const where = { businessId, productId: id, kind: { notIn: trackingMarkers } };
    const [product, total, rows] = await this.prisma.$transaction([
      this.prisma.product.findFirst({ where: { businessId, id } }),
      this.prisma.stockMovement.count({ where }),
      this.prisma.stockMovement.findMany({ where, orderBy: { id: 'desc' }, skip: (page - 1) * limit, take: limit }),
    ]);
    if (!product) throw new NotFoundException('Produk tidak ditemukan.');
    return {
      product: serializeProduct(product), page, totalPages: Math.ceil(total / limit),
      entries: rows.map(row => ({
        id: row.id, kind: row.kind, reference: row.reference, reason: row.reason, actorName: row.actorName,
        createdAt: row.createdAt, previousStock: row.previousStock, delta: row.delta, currentStock: row.currentStock,
        unitCost: row.unitCost === null ? null : documentAmount(row.unitCost), currencyCode: row.currencyCode,
        stockValue: carryingValue(row)?.toString() ?? null,
      })),
    };
  }

  /**
   * Get stock summary (low stock alerts)
   */
  async getStockSummary(businessId: string) {
    const products = await this.prisma.product.findMany({
      where: { businessId, trackStock: true },
      orderBy: { currentStock: 'asc' },
    });

    const lowStock = products.filter(
      (p) => p.lowStockAlert && p.currentStock <= p.lowStockAlert,
    );

    return {
      totalTracked: products.length,
      lowStockCount: lowStock.length,
      lowStockProducts: lowStock.map((p) => ({
        id: p.id,
        name: p.name,
        currentStock: p.currentStock,
        lowStockAlert: p.lowStockAlert,
        unit: p.unit,
      })),
    };
  }

  /**
   * Delete a product (hard delete since no deletedAt field)
   */
  async remove(businessId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id, businessId } });
      if (!product) throw new NotFoundException('Product not found');
      // Guard the delete itself so a concurrent order cannot lose its product through ON DELETE SET NULL.
      const removed = await tx.product.deleteMany({
        where: {
          id, businessId,
          purchaseOrderItems: { none: { OR: [
            { purchaseOrder: { businessId, status: { in: ['draft', 'sent'] } } },
            { receipts: { some: { stockProductId: id, actualQty: { gt: 0 } } } },
          ] } },
        },
      });
      if (!removed.count) throw new ConflictException('Produk ini masih diperlukan untuk pesanan pembelian atau koreksi penerimaan stok.');
      if (product.trackStock) await recordTracking(tx, product, false);
      return { success: true };
    });
  }
}
