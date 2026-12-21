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
  createdAt?: Date;
  kind: 'purchase' | 'purchase_correction' | 'purchase_return' | 'purchase_return_correction' |
    'purchase_replacement' | 'purchase_replacement_correction' |
    'delivery' | 'delivery_correction' | 'return' | 'return_correction' | 'adjustment' | 'count' | 'sale' |
    'pos_void' | 'pos_return' | 'pos_return_correction' | 'edit' | 'cost';
  delta: number;
  actorId?: string;
  sourceId?: string;
  reference?: string;
  reason?: string;
  price?: bigint;
  currencyCode?: string;
  reverseSource?: string;
  // A defective replacement must reverse the value of its own receipt.
  reverseReplacement?: { correctionIds: string[]; returnIds: string[] };
  reversedReturnIds?: string[];
  previouslyReversed?: number;
  override?: { unitCost: bigint | null; unitCostCurrencyCode: string | null };
};

// A supplier return can empty the shelf or remove a rounded portion of a shipment.
// Restore exactly that outflow unless the owner explicitly revalued the product.
async function restoreReturnValue(tx: Tx, change: Change, value: bigint | null, repriced: bigint | null) {
  const { businessId, productId, sourceId, delta, currencyCode } = change;
  const invalid = () => new ConflictException('Riwayat stok retur pemasok tidak sesuai. Periksa kartu stok.');
  if (!sourceId || change.reverseSource !== sourceId || delta <= 0 || !currencyCode) throw invalid();
  const origin = await tx.stockMovement.findFirst({
    where: { businessId, productId, sourceId, kind: 'purchase_return' },
    select: { id: true, delta: true, previousValue: true, stockValue: true, currencyCode: true },
  });
  if (!origin || origin.delta !== -delta || (origin.currencyCode && origin.currencyCode !== currencyCode)) throw invalid();
  let restored: bigint | null = null;
  if (origin.previousValue !== null || origin.stockValue !== null) {
    if (!origin.currencyCode || !origin.previousValue || !origin.stockValue ||
        !/^\d+$/.test(origin.previousValue) || !/^\d+$/.test(origin.stockValue)) throw invalid();
    restored = BigInt(origin.previousValue) - BigInt(origin.stockValue);
    if (restored < 0n) throw invalid();
  }
  if (await tx.stockMovement.findFirst({
    where: { businessId, productId, kind: 'cost', id: { gt: origin.id } }, select: { id: true },
  })) return repriced;
  if (restored === null && value === null) return null;
  if (restored === null || value === null) throw invalid();
  return value + restored;
}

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

// These internal markers change whether the item belongs on the balance sheet.
// They do not alter physical quantities or appear as adjustments on the stock card.
export const trackingMarkers = ['tracking_on', 'tracking_off'];

export async function recordTracking(tx: Tx, product: Product, enabled: boolean, actorId?: string) {
  const stockValue = carryingValue(product)?.toString() ?? null;
  await tx.stockMovement.create({ data: {
    businessId: product.businessId, productId: product.id, actorId,
    kind: enabled ? 'tracking_on' : 'tracking_off', previousStock: product.currentStock,
    currentStock: product.currentStock, delta: 0, previousValue: stockValue, stockValue,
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
  const replacement = kind === 'purchase_replacement' || kind === 'purchase_replacement_correction';
  if ((kind === 'purchase_return' || kind === 'purchase_return_correction' || replacement) &&
      currencyCode && change.currencyCode !== currencyCode) {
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
  } else {
    // Apply the current average to manual changes, sales and legacy reversals.
    value = previousValue === null ? null : previousStock ? previousValue + (delta < 0 ? -1n : 1n) *
      rounded(previousValue * BigInt(Math.abs(delta)), previousStock) : unitCost! * BigInt(currentStock);
    if (kind === 'purchase_return_correction') {
      value = await restoreReturnValue(tx, change, previousValue, value);
    } else if (previousValue !== null && change.reverseSource && currentStock > 0) {
      const undoPurchase = kind === 'purchase_correction' || kind === 'purchase_return';
      const originKind = kind === 'pos_void' || kind === 'pos_return' || kind === 'pos_return_correction' ? 'sale'
        : kind === 'purchase_return' && change.reverseReplacement
        ? 'purchase_replacement'
        : undoPurchase ? 'purchase' : replacement ? 'purchase_return' : 'delivery';
      const origin = await tx.stockMovement.findFirst({ where: {
        businessId, productId, sourceId: change.reverseSource, kind: originKind,
      } });
      // Returns and delivery corrections restore the original outflow even if
      // another shipment depleted the shelf. An explicit revaluation wins.
      const superseded: Prisma.StockMovementWhereInput[] = [{ kind: 'cost' }];
      // A cancelled return from this same receipt restored its original value.
      // Other depletions still prevent consuming an unrelated restock at the old price.
      if (undoPurchase) superseded.push({ currentStock: 0, ...(change.reversedReturnIds?.length && {
        OR: [{ kind: { not: 'purchase_return' } }, { sourceId: null }, { sourceId: { notIn: change.reversedReturnIds } }],
      }) });
      if (origin && origin.currencyCode === currencyCode && (origin.previousValue !== null || !origin.previousStock) && origin.stockValue !== null &&
          !await tx.stockMovement.findFirst({ where: { businessId, productId, id: { gt: origin.id },
            OR: superseded }, select: { id: true } })) {
        const difference = BigInt(origin.stockValue) - BigInt(origin.previousValue ?? '0');
        let original = difference < 0n ? -difference : difference;
        let originalQty = Math.abs(origin.delta);
        let undone = change.previouslyReversed ?? 0;
        // Corrected shipments and cancelled partial returns can leave unevenly
        // rounded portions. Only reverse the value still assigned to this shipment.
        const { correctionIds = [], returnIds = [] } = change.reverseReplacement ?? {};
        if (correctionIds.length || (returnIds.length && change.reversedReturnIds?.length)) {
          const changes = await tx.stockMovement.findMany({
            where: { businessId, productId, OR: [
              { kind: 'purchase_replacement_correction', sourceId: { in: correctionIds } },
              { kind: 'purchase_return', sourceId: { in: returnIds } },
            ] },
            select: { delta: true, previousValue: true, stockValue: true },
          });
          for (const movement of changes) {
            original += BigInt(movement.stockValue ?? '0') - BigInt(movement.previousValue ?? '0');
            originalQty += movement.delta;
          }
          if (originalQty < Math.abs(delta) || original < 0n || changes.length !== correctionIds.length + returnIds.length) {
            throw new ConflictException('Riwayat biaya barang pengganti tidak sesuai. Periksa kartu stok.');
          }
          undone = 0;
        }
        // Split reversals must return the exact same value as a single correction.
        const portion = (n: number) => rounded(original * BigInt(n), originalQty);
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
    createdAt: change.createdAt,
    previousStock, delta, currentStock, previousValue: previousValue?.toString(), stockValue, unitCost, currencyCode,
  } });
  return { ...product, currentStock, stockValue, unitCost, unitCostCurrencyCode: currencyCode };
}
