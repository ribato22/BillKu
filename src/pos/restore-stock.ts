import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { moveStock } from '../products/stock-ledger';

type Restoration = {
  businessId: string; actorId: string; itemId: string; qty: number; previousQty: number;
  sourceId: string; reference: string; reason: string; createdAt: Date; correction?: boolean;
};

// Restore only products that actually left stock at checkout. A later change
// to the tracking setting must never create an extra unit on the shelf.
export async function restoreStock(tx: Prisma.TransactionClient, args: Restoration) {
  const { businessId, actorId, itemId, qty, previousQty, sourceId, reference, reason, createdAt } = args;
  const origin = await tx.stockMovement.findFirst({
    where: { businessId, kind: 'sale', sourceId: itemId },
    select: { productId: true, delta: true, currencyCode: true },
  });
  if (!origin) return;
  if (previousQty < 0 || !qty || qty < 0 && !args.correction || previousQty + Math.abs(qty) > -origin.delta) {
    throw new ConflictException('Jumlah melebihi barang yang keluar dari stok.');
  }
  const product = await moveStock(tx, {
    businessId, productId: origin.productId, actorId, sourceId, reference, reason, createdAt,
    kind: args.correction ? 'pos_return_correction' : sourceId === itemId ? 'pos_void' : 'pos_return', delta: qty,
    reverseSource: itemId, previouslyReversed: previousQty,
  });
  if (origin.currencyCode && product.unitCostCurrencyCode && origin.currencyCode !== product.unitCostCurrencyCode) {
    throw new ConflictException('Mata uang persediaan berubah sejak penjualan.');
  }
}
