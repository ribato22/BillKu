import { Injectable, NotFoundException, BadRequestException, ConflictException, GoneException } from '@nestjs/common';
import { Prisma, Product } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { AdjustStockDto, CreateProductDto, StockCountDto, UpdateProductDto } from './dto';
import { carryingValue, moveStock, recordOpening, recordTracking, trackingMarkers } from './stock-ledger';
import { documentAmount } from '../payments/payment-receipt';

function fingerprint(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

// Match the exact carrying amount, not just the rounded average displayed
// on a stock card. Renaming or repricing a product does not revalue it.
function costVersion(product: Product) {
  return fingerprint([product.businessId, product.id, product.currentStock, carryingValue(product)?.toString(),
    product.unitCost?.toString(), product.unitCostCurrencyCode, product.trackStock, product.archivedAt]);
}

function costConflict(product: Product) {
  return new ConflictException({ statusCode: 409, code: 'PRODUCT_COST_CHANGED',
    message: 'Periksa stok dan harga perolehan terbaru sebelum mengubah nilai persediaan.', current: serializeProduct(product) });
}

function serializeProduct(product: Product) {
  return {
    ...product,
    costVersion: costVersion(product),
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

// A product can be referenced even after the last unit leaves the shelf.
// Optional document foreign keys would otherwise be cleared by a delete.
const unusedProduct: Prisma.ProductWhereInput = {
  archivedAt: null, currentStock: 0,
  items: { none: {} }, recurringInvoiceItems: { none: {} }, quotationItems: { none: {} },
  salesOrderItems: { none: {} }, creditNoteItems: { none: {} }, purchaseOrderItems: { none: {} },
  posTransactionItems: { none: {} },
};

// Stock movements survive legacy deletions and have no product FK. Ignore only
// initial zero stock and administrative edits with no physical change.
const stockHistory: Prisma.StockMovementWhereInput = {
  OR: [{ delta: { not: 0 } }, { kind: { notIn: ['opening', 'edit', 'cost', ...trackingMarkers] } }],
};

async function unusedIds(tx: Prisma.TransactionClient, businessId: string, products: Product[]) {
  const ids = products.filter(p => !p.archivedAt && !p.currentStock).map(p => p.id);
  if (!ids.length) return new Set<string>();
  const [unused, movements] = await Promise.all([
    tx.product.findMany({ where: { businessId, id: { in: ids }, ...unusedProduct }, select: { id: true } }),
    tx.stockMovement.groupBy({ by: ['productId'], where: { businessId, productId: { in: ids }, ...stockHistory } }),
  ]);
  const available = new Set(unused.map(p => p.id));
  for (const { productId } of movements) available.delete(productId);
  return available;
}

function productInUse() {
  return new ConflictException({ statusCode: 409, code: 'PRODUCT_IN_USE',
    message: 'Produk memiliki stok, riwayat transaksi, atau sudah diarsipkan. Pertahankan kartu stok dan gunakan arsip.' });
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
    options: { page?: number; pageSize?: number; search?: string; lowStock?: boolean; includeArchived?: boolean } = {},
  ) {
    const { page = 1, pageSize = 20, search, lowStock } = options;
    const skip = (page - 1) * pageSize;

    const where: Prisma.ProductWhereInput = { businessId, archivedAt: options.includeArchived ? undefined : null };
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

    const unused = await unusedIds(this.prisma, businessId, products);
    let result = products.map((p) => ({
      ...serializeProduct(p),
      deletionBlocked: !unused.has(p.id),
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
      deletionBlocked: !(await unusedIds(this.prisma, businessId, [product])).has(id),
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
          resourceId: row.id, changes: { name: data.name, price: data.price, unitCost: data.unitCost,
            unitCostCurrencyCode: row.unitCostCurrencyCode, appliedCostVersion: costVersion(row) } }, tx);
        return row;
      });
      return { ...serializeProduct(product), appliedCostVersion: costVersion(product) };
    } catch (error) {
      if (!id || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const existing = await this.prisma.product.findFirst({ where: { id, businessId } });
      if (!existing) throw new GoneException('Produk ini sudah dihapus.');
      // A later offline edit is based on the original creation, not on a
      // newer purchase returned by a retry of that creation.
      const prior = await this.prisma.auditLog.findFirst({ where: { id, businessId, userId, action: 'create',
        resource: 'product', resourceId: id }, select: { changes: true } });
      const appliedCostVersion: string | null = prior?.changes ? JSON.parse(prior.changes).appliedCostVersion ?? null : null;
      return { ...serializeProduct(existing), appliedCostVersion };
    }
  }

  /**
   * Update a product
   */
  async update(businessId: string, id: string, data: UpdateProductDto, actorId?: string, mode?: 'review-cost') {
    return this.prisma.$transaction(async tx => {
      const existing = await tx.product.findFirst({ where: { id, businessId } });
      if (!existing) throw new NotFoundException('Product not found');
      let request: { id: string; payloadHash: string; userId: string } | undefined;
      if (mode === 'review-cost' || data.expectedCostVersion !== undefined || data.costRequestId !== undefined) {
        if (data.unitCost === undefined || !actorId) throw new BadRequestException('Sertakan harga perolehan dan pemilik.');
        if (!data.expectedCostVersion || !data.costRequestId) throw costConflict(existing);
        const auditId = 'product-cost:' + businessId + ':' + data.costRequestId.toLowerCase();
        // A missing field keeps its value. An explicit null may clear it.
        const payloadHash = fingerprint([id, data.expectedCostVersion, {
          unitCost: data.unitCost, unitCostCurrencyCode: data.unitCostCurrencyCode,
          name: data.name, price: data.price, unit: data.unit, trackStock: data.trackStock,
          currentStock: data.currentStock, lowStockAlert: data.lowStockAlert,
        }]);
        const prior = await tx.auditLog.findUnique({ where: { id: auditId } });
        if (prior) {
          const saved = prior.changes && JSON.parse(prior.changes);
          if (prior.businessId !== businessId || prior.userId !== actorId || prior.resourceId !== id ||
              saved?.payloadHash !== payloadHash) throw costConflict(existing);
          return { ...serializeProduct(existing), appliedCostVersion: saved.appliedCostVersion as string };
        }
        if (data.expectedCostVersion !== costVersion(existing)) throw costConflict(existing);
        request = { id: auditId, payloadHash, userId: actorId };
      }
      if (existing.trackStock && data.trackStock === false && !(await unusedIds(tx, businessId, [existing])).has(id)) {
        throw productInUse();
      }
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
      const result = serializeProduct(updated);
      if (!request) return result;
      const appliedCostVersion = result.costVersion;
      await this.audit.log({ id: request.id, businessId, userId: request.userId, resource: 'product', resourceId: id,
        action: 'update', changes: { ...data, payloadHash: request.payloadHash, appliedCostVersion,
          previousStockValue: carryingValue(existing)?.toString() ?? null, stockValue: result.stockValue } }, tx);
      return { ...result, appliedCostVersion };
    });
  }

  async setArchived(businessId: string, id: string, userId: string, archived: boolean) {
    return this.prisma.$transaction(async tx => {
      const changed = await tx.product.updateMany({
        where: { id, businessId, archivedAt: archived ? null : { not: null } },
        data: { archivedAt: archived ? new Date() : null },
      });
      const product = await tx.product.findFirst({ where: { id, businessId } });
      if (!product) throw new NotFoundException('Produk tidak ditemukan.');
      if (changed.count) await this.audit.log({
        businessId, userId, resource: 'product', resourceId: id,
        action: archived ? 'archive' : 'restore', changes: { archivedAt: product.archivedAt },
      }, tx);
      return { ...serializeProduct(product), deletionBlocked: !(await unusedIds(tx, businessId, [product])).has(id) };
    });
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
      where: { businessId, trackStock: true, archivedAt: null },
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
   * Hard deletion is reserved for unused catalog entries.
   */
  async remove(businessId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id, businessId } });
      if (!product) throw new NotFoundException('Product not found');
      if (await tx.stockMovement.findFirst({ where: { businessId, productId: id, ...stockHistory }, select: { id: true } })) {
        throw productInUse();
      }
      const removed = await tx.product.deleteMany({ where: { id, businessId, ...unusedProduct } });
      if (!removed.count) throw productInUse();
      if (product.trackStock) await recordTracking(tx, product, false);
      return { success: true };
    });
  }
}
