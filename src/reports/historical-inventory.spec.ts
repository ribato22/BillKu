import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { carryingValue, moveStock, recordTracking } from '../products/stock-ledger';
import { historicalInventory } from './historical-inventory';

describe('inventory at the end of a WIB accounting day', () => {
  let db: PrismaService, products: ProductsService, dir: string, businessId: string, userId: string;
  const end = new Date('2025-01-31T17:00:00Z');
  const before = new Date(end.getTime() - 1);
  const after = (days: number) => new Date(end.getTime() + days * 86400000);
  const inventory = (until = end, code = 'IDR') => db.$transaction(tx =>
    historicalInventory(tx, businessId, code, code === 'IDR', until));

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-inventory-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    products = new ProductsService(db, new AuditService(db));
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  async function shop() {
    return db.business.create({ data: { name: 'Demo',
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
  }
  beforeEach(async () => {
    const business = await shop();
    businessId = business.id;
    userId = business.userId;
  });

  async function create(unitCost: number | null = 100, unitCostCurrencyCode = 'IDR', trackStock = true) {
    const product = await products.create(businessId, userId, {
      name: 'Kain', price: 250, trackStock, unitCost, unitCostCurrencyCode, currentStock: 2,
    });
    await db.product.update({ where: { id: product.id }, data: { createdAt: before } });
    await dateNewRows(product.id, before);
    return product.id;
  }
  async function dateNewRows(productId: string, createdAt: Date) {
    await db.stockMovement.updateMany({ where: { productId, createdAt: { gt: after(10) } }, data: { createdAt } });
  }

  it('chooses the last committed movement strictly before midnight and preserves the unrounded stock value', async () => {
    const productId = await create();
    await moveStock(db, { businessId, productId, kind: 'purchase', delta: 1, price: 101n, currencyCode: 'IDR' });
    await dateNewRows(productId, before);
    await moveStock(db, { businessId, productId, kind: 'delivery', delta: -3 });
    await dateNewRows(productId, end);
    const then = await inventory();
    expect(then).toEqual({ historyIncomplete: false, products: [
      { currentStock: 3, unitCost: 100n, stockValue: '301', unitCostCurrencyCode: 'IDR' },
    ] });
    expect(carryingValue(then.products[0])).toBe(301n);
    expect(await inventory(after(1))).toEqual({ products: [], historyIncomplete: false });
  });

  it('reads text timestamps and oversized opening values from the original SQLite migration', async () => {
    const productId = await create(Number.MAX_SAFE_INTEGER);
    await db.$executeRaw`UPDATE stock_movements SET created_at='2025-01-31 16:59:59', stock_value=NULL
      WHERE product_id=${productId}`;
    const then = await inventory();
    expect(then.historyIncomplete).toBe(false);
    expect(carryingValue(then.products[0])).toBe(18014398509481982n);
  });

  it('keeps an archived product valued without inserting a tracking change', async () => {
    const id = await create();
    await products.setArchived(businessId, id, userId, true);
    const then = await inventory();
    expect(then).toMatchObject({ historyIncomplete: false, products: [{ currentStock: 2, stockValue: '200' }] });
    expect(await inventory(new Date(Date.now() + 1000))).toEqual(then);
    expect(await db.stockMovement.count({ where: { productId: id } })).toBe(1);
  });

  it('retains legacy valuations across tracking edits and deletion, including cost changes while disabled', async () => {
    const id = await create();
    // Older versions allowed disabling and deleting a product that still held stock.
    const disabled = await db.product.update({ where: { id }, data: { trackStock: false } });
    await recordTracking(db, disabled, false, userId);
    await dateNewRows(id, end);
    await products.update(businessId, id, { unitCost: 150 }, userId);
    await dateNewRows(id, after(1));
    await products.update(businessId, id, { trackStock: true }, userId);
    await dateNewRows(id, after(2));
    expect((await products.stockCard(businessId, id)).entries.map(row => row.kind)).toEqual(['edit', 'cost', 'opening']);
    const removed = await db.product.delete({ where: { id } });
    await recordTracking(db, removed, false);
    await dateNewRows(id, after(3));
    expect(await inventory()).toMatchObject({ historyIncomplete: false, products: [{ stockValue: '200' }] });
    expect(await inventory(after(2))).toEqual({ historyIncomplete: false, products: [] });
    expect(await inventory(after(3))).toMatchObject({ historyIncomplete: false, products: [{ stockValue: '300' }] });
    expect(await inventory(after(4))).toEqual({ historyIncomplete: false, products: [] });
  });

  it('ignores later products and untracked periods, and flags missing history without copying the current balance', async () => {
    const id = await create(100, 'IDR', false);
    await products.update(businessId, id, { trackStock: true }, userId);
    await dateNewRows(id, end);
    await db.product.create({ data: { businessId, name: 'New', trackStock: true, currentStock: 6, createdAt: end } });
    expect(await inventory()).toEqual({ products: [], historyIncomplete: false });
    await db.product.create({ data: { businessId, name: 'Legacy', trackStock: true, currentStock: 8, createdAt: before,
      unitCost: 800, unitCostCurrencyCode: 'IDR' } });
    expect(await inventory()).toEqual({ products: [], historyIncomplete: true });
  });

  it('selects currencies at the cutoff, retains unknown costs and isolates businesses', async () => {
    const id = await create(80, 'USD');
    await products.update(businessId, id, { unitCost: 70, unitCostCurrencyCode: 'IDR' }, userId);
    await dateNewRows(id, end);
    await create(null);
    const other = await shop();
    const foreign = await products.create(other.id, other.userId, {
      name: 'Private', price: 900, trackStock: true, currentStock: 2, unitCost: 9, unitCostCurrencyCode: 'USD',
    });
    await dateNewRows(foreign.id, before);
    expect(await inventory(end, 'USD')).toMatchObject({
      historyIncomplete: false, products: [{ currentStock: 2, unitCost: 80n, unitCostCurrencyCode: 'USD', stockValue: '160' }],
    });
    expect(await inventory(after(1), 'USD')).toEqual({ products: [], historyIncomplete: false });
    expect((await inventory()).products).toContainEqual(expect.objectContaining({ unitCost: null, stockValue: null }));
  });

  it('uses legacy product audits to distinguish deletion and disabled tracking from missing data', async () => {
    const id = await create();
    const other = await create();
    await db.product.delete({ where: { id } });
    await db.product.update({ where: { id: other }, data: { trackStock: false } });
    await db.auditLog.createMany({ data: [
      { businessId, userId, resource: 'product', resourceId: id, createdAt: end, action: 'delete' },
      { businessId, userId, resource: 'product', resourceId: other, createdAt: before,
        action: 'update', changes: JSON.stringify({ trackStock: false }) },
    ] });
    expect(await inventory()).toMatchObject({ historyIncomplete: false, products: [{ stockValue: '200' }] });
    expect(await inventory(after(1))).toEqual({ historyIncomplete: false, products: [] });
  });

  it('rolls back deletion if the tracking marker cannot be recorded', async () => {
    const { id } = await products.create(businessId, userId, { name: 'Unused', price: 100, trackStock: true });
    await db.$executeRawUnsafe("CREATE TRIGGER fail_marker BEFORE INSERT ON stock_movements BEGIN SELECT RAISE(ABORT, 'test'); END");
    try {
      await expect(products.remove(businessId, id)).rejects.toThrow();
      expect(await products.findOne(businessId, id)).toMatchObject({ trackStock: true, currentStock: 0, deletionBlocked: false });
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_marker');
    }
  });
});
