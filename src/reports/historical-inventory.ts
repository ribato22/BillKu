import type { Prisma, Product } from '@prisma/client';
import { trackingMarkers } from '../products/stock-ledger';

type Valuation = Pick<Product, 'currentStock' | 'unitCost' | 'unitCostCurrencyCode' | 'stockValue'>;
type Snapshot = Valuation & { productId: string; kind: string };
export type StockIssue = { id: string; name: string; reason: 'cost' | 'history' };

export async function historicalInventory(db: Prisma.TransactionClient, businessId: string,
  currencyCode: string, defaultCurrency: boolean, end: Date, issues?: StockIssue[]) {
  // Opening movements from the original SQLite migration use CURRENT_TIMESTAMP
  // text, while Prisma writes epoch milliseconds. Use the committed sequence
  // within the cutoff, including when two events share a timestamp.
  const [rows, catalog, markers, audits] = await Promise.all([
    db.$queryRaw<Snapshot[]>`
      SELECT product_id AS productId, kind, current_stock AS currentStock,
             unit_cost AS unitCost, currency_code AS unitCostCurrencyCode, stock_value AS stockValue
      FROM stock_movements WHERE id IN (
        SELECT MAX(id) FROM stock_movements WHERE business_id = ${businessId}
        AND CASE WHEN typeof(created_at) = 'text'
          THEN julianday(created_at) < julianday(${end.toISOString()})
          ELSE created_at < ${BigInt(end.getTime())} END
        GROUP BY product_id
      )`,
    db.product.findMany({ where: { businessId }, select: { id: true, name: true, trackStock: true, createdAt: true } }),
    db.stockMovement.findMany({ where: { businessId, kind: { in: trackingMarkers } }, orderBy: { id: 'asc' },
      select: { productId: true, createdAt: true, kind: true } }),
    db.auditLog.findMany({ where: { businessId, resource: 'product', OR: [
      { action: 'delete' }, { action: 'update', changes: { contains: '"trackStock"' } },
    ] }, orderBy: { createdAt: 'asc' }, select: { resourceId: true, action: true, createdAt: true, changes: true } }),
  ]);
  const latest = new Map(rows.map(row => [row.productId, row]));
  const tracked = new Map(catalog.filter(p => p.createdAt < end || latest.has(p.id)).map(p => [p.id, p.trackStock]));
  const known = new Set<string>();
  // Before tracking markers, only product edit and deletion audits recorded these changes.
  for (const event of audits) {
    const id = event.resourceId;
    if (event.createdAt >= end) {
      if (!known.has(id) && latest.has(id) && !['cost', 'edit'].includes(latest.get(id)!.kind)) tracked.set(id, true);
      continue;
    }
    let enabled: unknown = false;
    if (event.action === 'update') {
      try { enabled = JSON.parse(event.changes!).trackStock; } catch { continue; }
    }
    if (typeof enabled === 'boolean') {
      tracked.set(id, enabled);
      known.add(id);
    }
  }
  // A marker is written only on an actual transition, so the first subsequent
  // marker can also establish the earlier state of a now-deleted product.
  for (const { productId, createdAt, kind } of markers) {
    if (createdAt < end) {
      tracked.set(productId, kind === 'tracking_on');
      known.add(productId);
    } else if (!known.has(productId) && (latest.has(productId) || tracked.has(productId))) {
      tracked.set(productId, kind === 'tracking_off');
      known.add(productId);
    }
  }
  const products: Valuation[] = [];
  const names = new Map(catalog.map(p => [p.id, p.name]));
  const report = (id: string, reason: StockIssue['reason']) => issues?.push({ id, name: names.get(id) ?? id, reason });
  let historyIncomplete = rows.some(row => !tracked.has(row.productId));
  if (defaultCurrency && historyIncomplete) {
    for (const row of rows) if (!tracked.has(row.productId)) report(row.productId, 'history');
  }
  for (const [id, enabled] of tracked) {
    if (!enabled) continue;
    const row = latest.get(id);
    if (!row) {
      historyIncomplete = true;
      if (defaultCurrency) report(id, 'history');
      continue;
    }
    if (row.currentStock <= 0 || (!defaultCurrency && row.unitCostCurrencyCode !== currencyCode)) continue;
    if ((row.unitCost === null || row.unitCostCurrencyCode === null) &&
        (row.unitCostCurrencyCode === currencyCode || (!row.unitCostCurrencyCode && defaultCurrency))) report(id, 'cost');
    products.push({ currentStock: Number(row.currentStock), unitCost: row.unitCost,
      unitCostCurrencyCode: row.unitCostCurrencyCode, stockValue: row.stockValue });
  }
  return { products, historyIncomplete };
}
