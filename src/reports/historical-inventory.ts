import type { Prisma, Product } from '@prisma/client';
import { carryingValue, trackingMarkers } from '../products/stock-ledger';

type Valuation = Pick<Product, 'currentStock' | 'unitCost' | 'unitCostCurrencyCode' | 'stockValue'>;
type Snapshot = Valuation & { productId: string; kind: string };
type Restatement = { productId: string; qty: bigint; previousValue: string | null;
  stockValue: string | null; currencyCode: string | null; repriced: bigint };
export type StockIssue = { id: string; name: string; reason: 'cost' | 'history' };

export async function historicalInventory(db: Prisma.TransactionClient, businessId: string,
  currencyCode: string, defaultCurrency: boolean, end: Date, issues?: StockIssue[]) {
  // Opening movements from the original SQLite migration use CURRENT_TIMESTAMP
  // text, while Prisma writes epoch milliseconds. Use the committed sequence
  // within the cutoff, including when two events share a timestamp.
  const [rows, catalog, markers, audits, restatements] = await Promise.all([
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
    // Voids remove the erroneous sale from its original day. Only cutoffs
    // between the two stock movements still need the original value restored.
    // Return revisions affect the original refund date. For a cutoff before
    // a revaluation, apply the signed quantity at the historical cost instead
    // of importing the later correction's value into the earlier balance.
    db.$queryRaw<Restatement[]>`
      SELECT s.product_id AS productId, -s.delta AS qty, s.previous_value AS previousValue,
             s.stock_value AS stockValue, s.currency_code AS currencyCode,
             EXISTS(SELECT 1 FROM stock_movements c WHERE c.business_id = s.business_id
               AND c.product_id = s.product_id AND c.kind = 'cost' AND c.id > s.id
               AND c.created_at < ${BigInt(end.getTime())}) AS repriced
      FROM stock_movements v JOIN stock_movements s ON s.business_id = v.business_id
        AND s.product_id = v.product_id AND s.source_id = v.source_id AND s.kind = 'sale'
      WHERE v.business_id = ${businessId} AND v.kind = 'pos_void'
        AND s.created_at < ${BigInt(end.getTime())} AND v.created_at >= ${BigInt(end.getTime())}
      UNION ALL
      SELECT v.product_id, v.delta, v.stock_value, v.previous_value, v.currency_code,
             EXISTS(SELECT 1 FROM stock_movements c WHERE c.business_id = v.business_id
               AND c.product_id = v.product_id AND c.kind = 'cost' AND c.id < v.id
               AND c.created_at >= ${BigInt(end.getTime())})
      FROM stock_movements v JOIN pos_returns r ON r.business_id = v.business_id
        AND r.id = substr(v.source_id, 1, instr(v.source_id, ':') - 1)
      WHERE v.business_id = ${businessId} AND v.kind = 'pos_return_correction'
        AND r.created_at < ${BigInt(end.getTime())} AND v.created_at >= ${BigInt(end.getTime())}`,
  ]);
  const latest = new Map(rows.map(row => [row.productId, row]));
  for (const movement of restatements) {
    const snapshot = latest.get(movement.productId);
    if (!snapshot) continue;
    const value = carryingValue(snapshot);
    if (movement.repriced && value !== null && snapshot.unitCost !== null) {
      // As in moveStock, an explicit revaluation supersedes the sale cost.
      const qty = BigInt(movement.qty), count = BigInt(snapshot.currentStock);
      const units = qty < 0n ? -qty : qty;
      const amount = count ? (value * units + count / 2n) / count : snapshot.unitCost * units;
      snapshot.stockValue = (qty < 0n ? value - amount : value + amount).toString();
    } else if (value !== null && movement.previousValue !== null && movement.stockValue !== null && movement.currencyCode === snapshot.unitCostCurrencyCode) {
      snapshot.stockValue = (value + BigInt(movement.previousValue) - BigInt(movement.stockValue)).toString();
    } else {
      snapshot.unitCost = null;
      snapshot.stockValue = null;
    }
    snapshot.currentStock = Number(snapshot.currentStock) + Number(movement.qty);
  }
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
