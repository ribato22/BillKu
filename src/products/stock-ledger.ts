import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, Product } from '@prisma/client';

type Tx = Prisma.TransactionClient;
type Valuation = Pick<Product, 'unitCost' | 'currentStock' | 'stockValue'>;

// Preserve the whole balance in minor units. A displayed average can lose a cent.
export function carryingValue(product: Valuation): bigint | null {
  if (product.unitCost === null) return null;
  return product.stockValue === null ? BigInt(product.currentStock) * product.unitCost : BigInt(product.stockValue);
}

function rounded(numerator: bigint, denominator: number) {
  const divisor = BigInt(denominator);
  return (numerator + divisor / 2n) / divisor;
}

type Change = {
  businessId: string;
  productId: string;
  kind: 'purchase' | 'purchase_correction' | 'purchase_return' | 'purchase_replacement' | 'delivery' | 'delivery_correction' | 'return' | 'return_correction' | 'adjustment' | 'count' | 'sale' | 'edit' | 'cost';
  delta: number;
  actorId?: string;
  sourceId?: string;
  reference?: string;
  reason?: string;
  price?: bigint;
  currencyCode?: string;
  reverseSource?: string;
  // A defective replacement must reverse the value of its own receipt.
  reverseReplacement?: boolean;
  previouslyReversed?: number;
  override?: { unitCost: bigint | null; unitCostCurrencyCode: string | null };
};

export async function recordOpening(tx: Tx, product: Product, actorId?: string) {
  if (!product.trackStock) return;
  const actor = actorId && await tx.user.findUnique({ where: { id: actorId }, select: { email: true } });
  await tx.stockMovement.create({ data: {
    businessId: product.businessId, productId: product.id, kind: 'opening', actorId,
    actorName: actor ? actor.email : null, previousStock: 0, delta: product.currentStock,
    currentStock: product.currentStock, stockValue: carryingValue(product)?.toString(),
    unitCost: product.unitCost, currencyCode: product.unitCostCurrencyCode,
  } });
}

// The caller claims the source document or request ID in this same transaction.
export async function moveStock(tx: Tx, change: Change) {
  const { businessId, productId, delta, kind, actorId, sourceId, reference, reason } = change;
  const product = await tx.product.findFirst({ where: { id: productId, businessId } });
  if (!product && change.reverseSource) throw new ConflictException('Stok produk asal tidak dapat dikoreksi. Periksa katalog.');
  if (!product) throw new NotFoundException('Produk tidak ditemukan.');
  if (!product.trackStock && !['delivery_correction', 'purchase_correction', 'edit', 'cost'].includes(kind)) {
    throw new ConflictException('Pelacakan stok berubah. Periksa kembali produk.');
  }
  const previousStock = product.currentStock;
  const currentStock = previousStock + delta;
  if (!Number.isInteger(delta) || currentStock < 0 || currentStock > 2147483647) {
    throw new ConflictException('Stok tidak mencukupi atau melebihi kapasitas.');
  }
  const previousValue = carryingValue(product);
  let unitCost = product.unitCost;
  let currencyCode = product.unitCostCurrencyCode;
  let value = previousValue;
  if ((kind === 'purchase_return' || kind === 'purchase_replacement') && currencyCode && change.currencyCode !== currencyCode) {
    throw new ConflictException('Mata uang retur pemasok berbeda dari persediaan.');
  }
  if (change.override) {
    unitCost = change.override.unitCost;
    currencyCode = change.override.unitCostCurrencyCode;
    value = unitCost === null ? null : unitCost * BigInt(currentStock);
  } else if (kind === 'purchase') {
    if (change.price === undefined || !change.currencyCode || delta <= 0) throw new ConflictException('Harga pembelian tidak tersedia.');
    if (previousStock && currencyCode && currencyCode !== change.currencyCode) {
      throw new ConflictException('Mata uang pembelian berbeda dari persediaan yang tersisa.');
    }
    // A positive opening balance without a cost must stay unvalued until reviewed.
    if (!previousStock || (previousValue !== null && currencyCode)) {
      currencyCode = change.currencyCode;
      value = (previousStock ? previousValue! : 0n) + change.price * BigInt(delta);
    } else {
      unitCost = currencyCode = value = null;
    }
  } else if (previousValue !== null) {
    // Apply the current average to manual changes, sales and legacy reversals.
    value = previousStock ? previousValue + (delta < 0 ? -1n : 1n) *
      rounded(previousValue * BigInt(Math.abs(delta)), previousStock) : unitCost! * BigInt(currentStock);
    if (change.reverseSource && currentStock > 0) {
      const undoPurchase = kind === 'purchase_correction' || kind === 'purchase_return';
      const originKind = kind === 'purchase_return' && change.reverseReplacement
        ? 'purchase_replacement'
        : undoPurchase ? 'purchase' : kind === 'purchase_replacement' ? 'purchase_return' : 'delivery';
      const origin = await tx.stockMovement.findFirst({ where: {
        businessId, productId, sourceId: change.reverseSource, kind: originKind,
      } });
      // Returns and delivery corrections restore the original outflow even if
      // another shipment depleted the shelf. An explicit revaluation wins.
      const superseded: Prisma.StockMovementWhereInput[] = [{ kind: 'cost' }];
      if (undoPurchase) superseded.push({ currentStock: 0 });
      if (origin && origin.currencyCode === currencyCode && (origin.previousValue !== null || !origin.previousStock) && origin.stockValue !== null &&
          !await tx.stockMovement.findFirst({ where: { businessId, productId, id: { gt: origin.id },
            OR: superseded }, select: { id: true } })) {
        const difference = BigInt(origin.stockValue) - BigInt(origin.previousValue ?? '0');
        const original = difference < 0n ? -difference : difference;
        // Split reversals must return the exact same value as a single correction.
        const undone = change.previouslyReversed ?? 0;
        const portion = (n: number) => rounded(original * BigInt(n), Math.abs(origin.delta));
        const reversed = portion(undone + Math.abs(delta)) - portion(undone);
        value = previousValue + (delta > 0 ? reversed : -reversed);
        if (value < 0n) throw new ConflictException('Koreksi melebihi nilai persediaan. Periksa transaksi sesudah penerimaan.');
      }
    }
  }
  if (value !== null && currentStock) unitCost = rounded(value, currentStock);
  if (unitCost !== null && unitCost > BigInt(Number.MAX_SAFE_INTEGER)) throw new ConflictException('Harga rata-rata terlalu besar.');
  const stockValue = value?.toString() ?? null;
  const updated = await tx.product.updateMany({
    where: { businessId, id: productId, currentStock: previousStock, trackStock: product.trackStock },
    data: { currentStock, stockValue, unitCost, unitCostCurrencyCode: currencyCode },
  });
  if (!updated.count) throw new ConflictException('Stok berubah. Muat ulang produk.');
  const actor = actorId && await tx.user.findUnique({ where: { id: actorId }, select: { email: true } });
  await tx.stockMovement.create({ data: {
    businessId, productId, kind, actorId, actorName: actor ? actor.email : null, sourceId, reference, reason,
    previousStock, delta, currentStock, previousValue: previousValue?.toString(), stockValue, unitCost, currencyCode,
  } });
  return { ...product, currentStock, stockValue, unitCost, unitCostCurrencyCode: currencyCode };
}
