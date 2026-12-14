import { Injectable, NotFoundException, BadRequestException, ConflictException, GoneException } from '@nestjs/common';
import { Prisma, Product } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateProductDto, UpdateProductDto } from './dto';

function serializeProduct(product: Product) {
  return {
    ...product,
    price: Number(product.price),
    unitCost: product.unitCost === null ? null : Number(product.unitCost),
  };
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
  async update(businessId: string, id: string, data: UpdateProductDto) {
    const product = await this.prisma.$transaction(async tx => {
      const existing = await tx.product.findFirst({
        where: { id, businessId }, select: { unitCost: true, unitCostCurrencyCode: true },
      });
      if (!existing) throw new NotFoundException('Product not found');
      const cost = await unitCostFields(tx, businessId, data);
      if (cost.unitCost !== undefined &&
          (cost.unitCost !== existing.unitCost || cost.unitCostCurrencyCode !== existing.unitCostCurrencyCode)) {
        await tx.purchaseReceiptItem.updateMany({ where: { costSourceProductId: id }, data: { costSourceProductId: null } });
      }
      return tx.product.update({
        where: { id, businessId },
        data: {
          name: data.name,
          price: data.price !== undefined ? BigInt(data.price) : undefined,
          ...cost,
          unit: data.unit,
          trackStock: data.trackStock,
          currentStock: data.currentStock,
          lowStockAlert: data.lowStockAlert,
        },
      });
    });
    return serializeProduct(product);
  }

  /**
   * Adjust stock for a product
   */
  async adjustStock(businessId: string, id: string, adjustment: number, reason?: string) {
    return this.prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id, businessId } });
      if (!product) throw new NotFoundException('Product not found');
      if (!product.trackStock) throw new BadRequestException('Stock tracking is not enabled for this product');
      if (product.currentStock + adjustment < 0) {
        throw new BadRequestException(`Insufficient stock. Current: ${product.currentStock}, adjustment: ${adjustment}`);
      }
      const updated = await tx.product.update({ where: { id, businessId }, data: { currentStock: { increment: adjustment } } });
      return { ...serializeProduct(updated), previousStock: product.currentStock, adjustment, reason: reason || null };
    });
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
    // Guard the delete itself so a concurrent order cannot lose its product through ON DELETE SET NULL.
    const removed = await this.prisma.product.deleteMany({
      where: {
        id, businessId,
        purchaseOrderItems: { none: { OR: [
          { purchaseOrder: { businessId, status: { in: ['draft', 'sent'] } } },
          { receipts: { some: { stockProductId: id, actualQty: { gt: 0 } } } },
        ] } },
      },
    });
    if (!removed.count) {
      if (!await this.prisma.product.count({ where: { id, businessId } })) throw new NotFoundException('Product not found');
      throw new ConflictException('Produk ini masih diperlukan untuk pesanan pembelian atau koreksi penerimaan stok.');
    }
    return { success: true };
  }
}
