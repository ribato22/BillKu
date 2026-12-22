import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from '../reports/reports.service';
import { SaveHistoricalCostDto } from './historical-cost.dto';
import { HistoricalCostService } from './historical-cost.service';
import { captureIssuedCosts, historicalCostResource, readInvoiceMargin } from './invoice-margin';
import { SalesReturnsService } from './sales-returns.service';

describe('owner supplied historical invoice costs', () => {
  const first = new Date('2026-01-31T16:59:59.999Z');
  const second = new Date('2026-01-31T17:00:00Z');
  const january = { currencyCode: 'IDR', from: '2026-01-01', to: '2026-01-31' };
  const february = { currencyCode: 'IDR', from: '2026-02-01', to: '2026-02-28' };
  let dir: string, db: PrismaService, costs: HistoricalCostService, returns: SalesReturnsService, reports: ReportsService;
  let businessId: string, actor: string, customerId: string;
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-historical-cost-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const audit = new AuditService(db);
    costs = new HistoricalCostService(db, audit);
    returns = new SalesReturnsService(db, audit);
    reports = new ReportsService(db, new ReceivablesService(db));
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    const business = await db.business.create({ data: {
      name: 'Test', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    businessId = business.id;
    actor = business.userId;
    customerId = (await db.customer.create({ data: { businessId, name: 'Buyer' } })).id;
  });
  const detail = (id: string) => costs.detail(businessId, id, actor);
  const save = (id: string, dto: SaveHistoricalCostDto) => costs.save(businessId, id, actor, dto);
  const draftInput = (expectedVersion: string, invoiceItemId: string, unitCost: number) => ({
    expectedVersion, items: [{ invoiceItemId, unitCost }], requestId: randomUUID(), reason: 'Nota pembelian lama',
  });
  const correction = (version: string, item: string, price: number) => ({
    ...draftInput(version, item, price), correction: true, reason: 'Perbaikan salah ketik',
  });
  async function sale(paid = 300) {
    const product = await db.product.create({ data: {
      businessId, name: 'Kain', unit: 'm', unitCost: 150, unitCostCurrencyCode: 'IDR', price: 200,
    } });
    return db.invoice.create({ data: {
      businessId, customerId, status: paid === 300 ? 'paid' : paid ? 'partial' : 'sent', issueDate: first, dueDate: second,
      invoiceNumber: randomUUID(), publicId: randomUUID(), currencyCode: 'IDR', currencyMinorUnit: 0,
      subtotal: 300, total: 300, items: { create: { productId: product.id, description: 'Kain', qty: 1.5, unitPrice: 200, total: 300 } },
      payments: paid ? { create: { date: first, amount: paid, currencyCode: 'IDR', method: 'cash' } } : undefined,
    }, include: { items: true, payments: true } });
  }

  async function giveaway() {
    const { id, items: [line] } = await sale(0);
    await db.invoice.update({ where: { id }, data: {
      total: 0, discountType: 'percent', discountValue: 100, discountAmount: 300,
      items: { update: { where: { id: line.id }, data: { qty: 3, unitPrice: 100 } } },
    } });
    const ship = async (qty: number, confirmedAt: Date | null) => {
      const note = await db.deliveryNote.create({ data: {
        businessId, invoiceId: id, noteNumber: randomUUID(), recipient: 'Buyer', deliveryDate: first, confirmedAt,
        items: { create: { invoiceItemId: line.id, description: line.description, qty, stockProductId: line.productId, stockDeducted: qty } },
      }, include: { items: true } });
      return note.items[0].id;
    };
    const giveBack = (deliveryItemId: string, createdAt: Date, reversedAt: Date | null, restock: boolean, costAmount: string | null) =>
      db.salesReturn.create({ data: {
        businessId, invoiceId: id, actorId: actor, reason: 'Retur barang gratis', requestId: randomUUID(),
        publicId: randomUUID(), returnNumber: randomUUID(), payloadHash: 'test', currencyCode: 'IDR',
        total: 0, creditAmount: 0, refundAmount: 0, remainingAfter: 0, createdAt, reversedAt,
        items: { create: { deliveryItemId, invoiceItemId: line.id, stockProductId: line.productId,
          description: line.description, qty: 1, amount: 0, costAmount, restock } },
      } });
    return { id, line, ship, giveBack };
  }

  const credit = (invoiceId: string, amount: number, appliedAt: Date | null = first, currencyCode = 'IDR') =>
    db.creditNote.create({ data: {
      invoiceId, businessId, customerId, currencyCode, issueDate: second, appliedAt, creditNoteNumber: randomUUID(),
      status: 'applied', total: amount, appliedAmount: amount,
    } });

  it('uses the credited tax-inclusive price but keeps the entire cost in the margin and historical preview', async () => {
    const { id, items: [line] } = await sale(0);
    await db.invoice.update({ where: { id }, data: { taxAmount: 30, total: 330 } });
    const stale = draftInput((await detail(id)).version, line.id, 80);
    const note = await credit(id, 110);
    await credit(id, 200, first, 'USD');
    await expect(save(id, stale)).rejects.toThrow('Faktur berubah');
    const request = draftInput((await detail(id)).version, line.id, 80);
    const values = { netSales: 200, totalCost: 120, grossProfit: 80, marginPercent: 40 };
    expect((await costs.preview(businessId, id, actor, request)).after).toMatchObject(values);
    await save(id, request);
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({ ...values, manualCreditAmount: 110 });
    await db.creditNote.update({ where: { id: note.id }, data: { status: 'cancelled', cancelledAt: second } });
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({ netSales: 300, totalCost: 120, grossProfit: 180 });
  });

  it('deducts a return only once alongside standalone credits, including a fully credited sale', async () => {
    const { id, items: [line] } = await sale(0);
    await save(id, draftInput((await detail(id)).version, line.id, 80));
    await returns.create(businessId, id, actor, {
      expectedVersion: (await returns.list(businessId, id, actor)).version, requestId: randomUUID(), reason: 'Retur',
      items: [{ invoiceItemId: line.id, qty: 0.5, restock: false }], confirmedRefundAmount: 0,
    });
    await credit(id, 50);
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({
      manualCreditAmount: 50, netSales: 150, totalCost: 80, grossProfit: 70, marginPercent: 46.67,
    });
    await credit(id, 150);
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({
      manualCreditAmount: 200, netSales: 0, totalCost: 80, grossProfit: -80, marginPercent: null,
    });
  });

  it.each(['delivery', 'credit'])('protects fully credited goods when %s comes first, even after cancellation', async firstEvent => {
    const { id, line, ship } = await giveaway();
    await db.invoice.update({ where: { id }, data: { total: 300, discountAmount: 0 } });
    const note = await credit(id, 300, firstEvent === 'delivery' ? null : first);
    const stale = draftInput((await detail(id)).version, line.id, 80);
    await ship(1, firstEvent === 'delivery' ? first : second);
    await expect(save(id, stale)).rejects.toThrow('Faktur berubah');
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    await save(id, draftInput((await detail(id)).version, line.id, 80));
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-02' } });
    await db.creditNote.update({ where: { id: note.id }, data: { status: 'cancelled', cancelledAt: new Date('2026-03-01') } });
    await expect(save(id, correction((await detail(id)).version, line.id, 120))).rejects.toThrow('2026-02 WIB');
    expect((await detail(id)).before.totalCost).toBe(240);
  });

  it('recognises free goods on confirmed deliveries, corrections, restocks and their cancellations in each WIB month', async () => {
    const { id, line, ship, giveBack } = await giveaway();
    await captureIssuedCosts(db, id, businessId, 'draft');
    await db.product.update({ where: { id: line.productId! }, data: { unitCost: 800 } });
    await ship(1, null);
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ invoiceCount: 0, freeGoodsCost: 0 });
    const deliveryItemId = await ship(2, first);
    await db.deliveryCorrection.create({ data: {
      deliveryItemId, id: randomUUID(), previousQty: 2, actualQty: 1, stockRestored: 1, reason: 'Jumlah aktual',
      actorId: actor, actorEmail: 'owner@example.test', createdAt: second,
    } });
    await giveBack(deliveryItemId, new Date('2026-02-28T17:00:00Z'), new Date('2026-03-31T17:00:00Z'), true, '150');
    for (const [period, change] of [
      [january, 300], [february, -150], [{ from: '2026-03-01', to: '2026-03-31' }, -150], [{ from: '2026-04-01' }, 150], [{}, 150],
    ] as const) {
      expect(await reports.getProfitLoss(businessId, period)).toMatchObject({
        freeGoodsCost: change, costOfGoodsSold: change, netProfit: -change, revenue: 0, taxCollected: 0,
        totalExpenses: 0, returns: 0, customerRefunds: 0, missingCostCount: 0,
      });
    }
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: 0 });
    expect(await reports.getProfitLoss(businessId, { currencyCode: 'USD' })).toMatchObject({ freeGoodsCost: 0 });
  });

  it('allocates free goods from the frozen line cost and never charges a damaged return twice', async () => {
    const { id, line, ship, giveBack } = await giveaway();
    await captureIssuedCosts(db, id, businessId, 'draft');
    await db.invoiceItemCost.update({ where: { itemId: line.id }, data: { lineCost: '100' } });
    const one = await ship(1, first);
    const two = await ship(2, second);
    await giveBack(one, new Date('2026-03-01'), null, false, '33');
    await giveBack(two, new Date('2026-04-01'), null, true, '34');
    for (const [period, change] of [
      [january, 33], [february, 67], [{ from: '2026-03-01', to: '2026-03-31' }, 0], [{ from: '2026-04-01' }, -34], [{}, 66],
    ] as const) {
      expect(await reports.getProfitLoss(businessId, period)).toMatchObject({ freeGoodsCost: change, costOfGoodsSold: change });
    }
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({ totalCost: 66 });
  });

  it('invalidates free goods previews on delivery and protects only lines with closed activity', async () => {
    const { id, line, ship } = await giveaway();
    const pending = await db.invoiceItem.create({ data: { invoiceId: id, description: 'Barang kedua', qty: 1 } });
    const stale = draftInput((await detail(id)).version, line.id, 25);
    await ship(1, first);
    await expect(save(id, stale)).rejects.toThrow('Faktur berubah');
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    const version = (await detail(id)).version;
    await expect(save(id, draftInput(version, line.id, 25))).rejects.toThrow('2026-01 WIB');
    await save(id, draftInput(version, pending.id, 12));
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ missingCostCount: 1, freeGoodsCost: 0 });
  });

  it('flags only affected unknown free goods costs, replays their corrections and protects closed deliveries', async () => {
    const { id, line, ship, giveBack } = await giveaway();
    await db.invoiceItem.create({ data: { invoiceId: id, description: 'Belum diserahkan', qty: 1 } });
    const delivery = await ship(1, first);
    await giveBack(delivery, second, null, true, null);
    for (const period of [january, february]) {
      expect(await reports.getProfitLoss(businessId, period)).toMatchObject({ missingInvoiceCount: 1, missingCostCount: 1 });
      expect(await costs.list(businessId, actor, period)).toMatchObject({ total: 1, invoices: [{ id, missingCostCount: 1 }] });
    }
    await save(id, draftInput((await detail(id)).version, line.id, 0));
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ missingInvoiceCount: 0, freeGoodsCost: 0 });
    const change = correction((await detail(id)).version, line.id, 40);
    const result = await save(id, change);
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ freeGoodsCost: 40 });
    expect(await reports.getProfitLoss(businessId, february)).toMatchObject({ freeGoodsCost: -40 });
    expect((await costs.list(businessId, actor, january)).total).toBe(0);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    expect(await save(id, change)).toEqual(result);
    await expect(save(id, correction((await detail(id)).version, line.id, 50))).rejects.toThrow('2026-01 WIB');
  });

  it('previews known figures, freezes costs only in the snapshot and replays a lost response exactly once', async () => {
    const original = await sale(120);
    const { id, items: [line] } = original;
    const productBefore = await db.product.findUniqueOrThrow({ where: { id: line.productId! } });
    const state = await detail(id);
    expect(state).toMatchObject({
      missingCostCount: 1, history: [], items: [{ unitCost: null, lineCost: null, missing: true, unit: 'm' }],
      before: { netSales: 300, totalCost: 0, grossProfit: 300, marginPercent: 100, missingCostCount: 1 },
    });
    const request = draftInput(state.version, line.id, 80);
    const preview = await costs.preview(businessId, id, actor, request);
    expect(preview.after).toEqual({ netSales: 300, totalCost: 120, grossProfit: 180, marginPercent: 60, missingCostCount: 0 });
    expect(await db.invoiceCostSnapshot.findUnique({ where: { invoiceId: id } })).toBeNull();
    expect(await detail(id)).toEqual(state);
    expect(await Promise.all([save(id, request), save(id, request)])).toEqual([preview, preview]);
    await expect(save(id, { ...request, reason: 'Tidak sama' })).rejects.toMatchObject({ status: 409 });
    await expect(save(id, { ...request, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    const saved = await detail(id);
    expect(saved).toMatchObject({
      missingCostCount: 0, items: [{ missing: false, unitCost: 80, lineCost: 120 }],
      history: [{ actorName: expect.stringContaining('@example.test'), reason: request.reason,
        items: [{ invoiceItemId: line.id, unitCost: 80, lineCost: 120, previous: null }] }],
    });
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({
      status: 'complete', historicalCostCount: 1, totalCost: 120, grossProfit: 180, marginPercent: 60,
    });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({
      revenue: 120, costOfGoodsSold: 48, grossProfit: 72, missingInvoiceCount: 0,
    });
    expect(await db.product.findUniqueOrThrow({ where: { id: line.productId! } })).toEqual(productBefore);
    expect(await db.invoice.findUnique({ where: { id }, include: { items: true, payments: true } })).toEqual(original);
    await expect(save(id, draftInput(saved.version, line.id, 20))).rejects.toMatchObject({ status: 409 });
  });

  it('fills foreign or unknown costs in parts, preserving explicit zero and exact existing line costs', async () => {
    const { id, items: [known] } = await sale();
    await db.invoiceItem.createMany({ data: ['Missing', 'Foreign', 'Zero'].map(description => ({
      invoiceId: id, description, qty: 1, unitPrice: 0, total: 0,
    })) });
    await captureIssuedCosts(db, id, businessId, 'draft');
    const items = await db.invoiceItem.findMany({ where: { invoiceId: id } });
    const find = (label: string) => items.find(item => item.description === label)!.id;
    await db.invoiceItemCost.update({ where: { itemId: known.id }, data: { lineCost: '221' } });
    await db.invoiceItemCost.update({ where: { itemId: find('Foreign') }, data: { currencyCode: 'USD', unitCost: 500 } });
    await db.invoiceItemCost.update({ where: { itemId: find('Zero') }, data: { currencyCode: 'IDR', unitCost: 0 } });
    const initial = await detail(id);
    expect(initial.before).toMatchObject({ totalCost: 221, missingCostCount: 2 });
    for (const itemId of [known.id, find('Zero')]) {
      await expect(save(id, draftInput(initial.version, itemId, 10))).rejects.toMatchObject({ status: 409 });
    }
    const zero = draftInput(initial.version, find('Missing'), 0);
    expect((await save(id, zero)).after).toMatchObject({ totalCost: 221, missingCostCount: 1 });
    const next = await detail(id);
    await expect(save(id, draftInput(next.version, find('Missing'), 1))).rejects.toMatchObject({ status: 409 });
    const last = await save(id, draftInput(next.version, find('Foreign'), 9));
    expect(last.after).toMatchObject({ missingCostCount: 0, totalCost: 230, grossProfit: 70 });
    expect((await save(id, zero)).after.missingCostCount).toBe(1);
    expect((await detail(id)).history).toHaveLength(2);
    expect(await costs.list(businessId, actor)).toMatchObject({ total: 0 });
    expect((await reports.getProfitLoss(businessId)).costOfGoodsSold).toBe(230);
  });

  it('limits corrections to manual rows, including v1.23 entries, and rejects foreign owners and mixed operations', async () => {
    const { id, items: [frozen] } = await sale();
    const add = (description: string) => db.invoiceItem.create({ data: { invoiceId: id, description, unitPrice: 0 } });
    const manual = await add('Entered manually');
    const missing = await add('Unknown');
    await captureIssuedCosts(db, id, businessId, 'draft');
    const first = draftInput((await detail(id)).version, manual.id, 7);
    await save(id, first);
    // Initial entries in v1.23 have no correction flag.
    const log = await db.auditLog.findFirstOrThrow({ where: { businessId, resource: historicalCostResource, resourceId: id } });
    const initial = JSON.parse(log.changes!);
    delete initial.correction;
    await db.auditLog.update({ where: { id: log.id }, data: { changes: JSON.stringify(initial) } });
    const state = await detail(id);
    expect(state.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoiceItemId: frozen.id, correctable: false, missing: false }),
      expect.objectContaining({ invoiceItemId: missing.id, correctable: false, missing: true }),
      expect.objectContaining({ invoiceItemId: manual.id, correctable: true, missing: false }),
    ]));
    const update = correction(state.version, manual.id, 8);
    for (const item of [frozen, missing]) {
      const denied = correction(state.version, item.id, 8);
      await expect(costs.preview(businessId, id, actor, denied)).rejects.toMatchObject({ status: 409 });
      await expect(save(id, denied)).rejects.toMatchObject({ status: 409 });
      await expect(save(id, { ...update, items: [...update.items, ...denied.items] })).rejects.toMatchObject({ status: 409 });
    }
    const other = await db.business.create({ data: {
      name: 'Other', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    await expect(costs.preview(businessId, id, other.userId, update)).rejects.toMatchObject({ status: 404 });
    await expect(costs.save(other.id, id, other.userId, update)).rejects.toMatchObject({ status: 404 });
    expect(await detail(id)).toEqual(state);
    expect((await save(id, update)).after).toMatchObject({ totalCost: 233, missingCostCount: 1 });
    expect((await detail(id)).items.find(row => row.invoiceItemId === frozen.id)).toMatchObject({ unitCost: 150, lineCost: 225 });
  });

  it('audits manual corrections through explicit zero, rejects stale A to B to A previews and safely replays retries', async () => {
    const { id, items: [line] } = await sale();
    await save(id, draftInput((await detail(id)).version, line.id, 80));
    const { version } = await detail(id);
    const stale = correction(version, line.id, 95);
    const zero = correction(version, line.id, 0);
    await expect(save(id, correction(version, line.id, 80))).rejects.toMatchObject({ status: 400 });
    await expect(save(id, { ...zero, reason: '  ' })).rejects.toMatchObject({ status: 400 });
    for (const value of [null, 'true', 'false', 1, 0]) {
      const dto = plainToInstance(SaveHistoricalCostDto, { ...zero, correction: value }, { enableImplicitConversion: true });
      expect(await validate(dto)).not.toHaveLength(0);
    }
    const preview = await costs.preview(businessId, id, actor, zero);
    expect(preview.before.totalCost).toBe(120);
    expect(preview.after).toMatchObject({ totalCost: 0, grossProfit: 300, missingCostCount: 0 });
    expect(await Promise.all([save(id, zero), save(id, zero)])).toEqual([preview, preview]);
    await expect(save(id, { ...zero, correction: false })).rejects.toMatchObject({ status: 409 });
    await expect(save(id, { ...stale, requestId: zero.requestId })).rejects.toMatchObject({ status: 409 });
    const current = await detail(id);
    expect(current.items[0]).toMatchObject({ unitCost: 0, correctable: true, missing: false });
    expect(current.history).toHaveLength(2);
    expect(current.history[0]).toMatchObject({
      correction: true, reason: zero.reason, actorName: expect.stringContaining('@example.test'),
      items: [{ invoiceItemId: line.id, unitCost: 0, lineCost: 0, previous: { unitCost: '80', lineCost: '120' } }],
    });
    await save(id, correction(current.version, line.id, 80));
    const restored = await detail(id);
    expect(restored.version).not.toBe(version);
    expect(restored.before.totalCost).toBe(120);
    expect(restored.history[0]).toMatchObject({ correction: true, items: [{ unitCost: 80, previous: { unitCost: '0' } }] });
    await expect(costs.preview(businessId, id, actor, stale)).rejects.toMatchObject({ status: 409 });
    await expect(save(id, stale)).rejects.toMatchObject({ status: 409 });
    expect(await save(id, zero)).toEqual(preview);
    expect(await detail(id)).toEqual(restored);
  });

  it('reallocates corrected costs over WIB installments and later fractional returns without changing cash or documents', async () => {
    const { id, items: [line] } = await sale(120);
    await save(id, draftInput((await detail(id)).version, line.id, 80));
    await db.invoice.update({ where: { id }, data: { status: 'paid', payments: {
      create: { date: second, amount: 180, method: 'transfer', currencyCode: 'IDR' },
    } } });
    const { version } = await returns.list(businessId, id, actor);
    const proof = await returns.create(businessId, id, actor, {
      expectedVersion: version, requestId: randomUUID(), reason: 'Retur', items: [{ invoiceItemId: line.id, qty: 0.5, restock: false }],
      confirmedRefundAmount: 100, refundMethod: 'transfer',
    });
    await db.salesReturn.updateMany({ where: { invoiceId: id }, data: { createdAt: new Date('2026-02-28T17:00:00Z') } });
    const originalProof = await returns.publicProof(proof.publicId!);
    const cash = await reports.getCashFlowStatement(businessId);
    const march = { from: '2026-03-01', to: '2026-03-31' };
    const costsByMonth = () => Promise.all([january, february, march].map(async period =>
      (await reports.getProfitLoss(businessId, period)).costOfGoodsSold));
    const update = correction((await detail(id)).version, line.id, 5);
    const preview = await costs.preview(businessId, id, actor, update);
    expect(preview.before).toMatchObject({ totalCost: 80, netSales: 200, grossProfit: 120 });
    expect(preview.after).toMatchObject({ totalCost: 5, netSales: 200, grossProfit: 195, marginPercent: 97.5 });
    expect(await costsByMonth()).toEqual([48, 72, -40]);
    expect(await save(id, update)).toEqual(preview);
    expect(await costsByMonth()).toEqual([3, 5, -3]);
    expect(await db.salesReturnItem.findFirstOrThrow({ where: { invoiceItemId: line.id } })).toMatchObject({ costAmount: '3' });
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({ totalCost: 5, grossProfit: 195 });
    expect(await reports.getCashFlowStatement(businessId)).toEqual(cash);
    expect(await returns.publicProof(proof.publicId!)).toEqual(originalProof);
  });

  it('uses the original cumulative allocation for fractional returns posted across different WIB months', async () => {
    const { id, items: [item] } = await sale();
    const giveBack = async () => {
      const { version } = await returns.list(businessId, id, actor);
      return returns.create(businessId, id, actor, {
        expectedVersion: version, items: [{ invoiceItemId: item.id, qty: 0.5, restock: false }], requestId: randomUUID(),
        reason: 'Retur', confirmedRefundAmount: 100, refundMethod: 'transfer',
      });
    };
    const stale = draftInput((await detail(id)).version, item.id, 5);
    await giveBack();
    await expect(save(id, stale)).rejects.toMatchObject({ status: 409 });
    await giveBack();
    await db.salesReturn.updateMany({ where: { invoiceId: id }, data: { createdAt: second } });
    const amounts = async () => (await db.salesReturnItem.findMany({
      where: { invoiceItemId: item.id }, orderBy: { id: 'asc' },
    })).map(row => row.costAmount);
    expect(await amounts()).toEqual([null, null]);
    expect(await costs.list(businessId, actor, february)).toMatchObject({ total: 1, invoices: [{ returnCount: 2 }] });
    const request = draftInput((await detail(id)).version, item.id, 5);
    const result = await costs.preview(businessId, id, actor, request);
    expect(result.after).toMatchObject({ netSales: 100, totalCost: 3, grossProfit: 97 });
    expect(await amounts()).toEqual([null, null]);
    expect(await save(id, request)).toEqual(result);
    expect(await amounts()).toEqual(['3', '2']);
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ costOfGoodsSold: 8, grossProfit: 292 });
    expect(await reports.getProfitLoss(businessId, february)).toMatchObject({
      revenue: -200, costOfGoodsSold: -5, grossProfit: -195, missingInvoiceCount: 0,
    });
    await giveBack();
    expect(await amounts()).toEqual(['3', '2', '3']);
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 0, costOfGoodsSold: 0, grossProfit: 0 });
  });

  it('matches the report period and currency, refuses stale or invalid changes, and isolates tenants', async () => {
    const { id, items: [item] } = await sale();
    await sale(0);
    const draft = await sale(0);
    await db.invoice.update({ where: { id: draft.id }, data: { status: 'draft' } });
    const { version } = await detail(id);
    const dto = draftInput(version, item.id, 0);
    const foreign = await db.business.create({ data: {
      name: 'Foreign', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    await expect(costs.detail(businessId, id, foreign.userId)).rejects.toMatchObject({ status: 404 });
    await expect(costs.save(foreign.id, id, foreign.userId, dto)).rejects.toMatchObject({ status: 404 });
    await expect(detail(draft.id)).rejects.toMatchObject({ status: 409 });
    expect(await costs.list(businessId, actor, { limit: 1 })).toMatchObject({ total: 2, totalPages: 2 });
    expect(await costs.list(businessId, actor, january)).toMatchObject({ total: 1, invoices: [{ id }] });
    expect(await costs.list(businessId, actor, february)).toMatchObject({ total: 0 });
    expect(await costs.list(businessId, actor, { currencyCode: 'USD' })).toMatchObject({ total: 0 });
    expect(await costs.list(businessId, foreign.userId)).toMatchObject({ total: 0 });
    await expect(save(id, { ...dto, reason: '  ' })).rejects.toMatchObject({ status: 400 });
    await expect(save(id, { ...dto, items: [...dto.items, ...dto.items] })).rejects.toMatchObject({ status: 400 });
    await expect(save(id, draftInput(version, draft.items[0].id, 1))).rejects.toMatchObject({ status: 400 });
    for (const unitCost of [null, '', '0', true, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ...dto, items: [{ invoiceItemId: item.id, unitCost }] };
      const instance = plainToInstance(SaveHistoricalCostDto, invalid, { enableImplicitConversion: true });
      expect(await validate(instance)).not.toHaveLength(0);
    }
    await db.payment.updateMany({ where: { invoiceId: id }, data: { date: second } });
    await expect(save(id, dto)).rejects.toMatchObject({ status: 409 });
    expect(await db.auditLog.count({ where: { businessId, resource: historicalCostResource } })).toBe(0);
    expect(await db.invoiceCostSnapshot.findUnique({ where: { invoiceId: id } })).toBeNull();
  });

  it('replays original and replacement costs, posts only the signed difference and preserves earlier WIB periods', async () => {
    const { id, items: [line] } = await sale();
    const originalDate = new Date('2026-02-28T16:59:59.999Z');
    const replacementDate = new Date('2026-02-28T17:00:00Z');
    const cancellationDate = new Date('2026-03-31T17:00:00Z');
    const march = { from: '2026-03-01', to: '2026-03-31' };
    const april = { from: '2026-04-01', to: '2026-04-30' };
    const version = async () => (await returns.list(businessId, id, actor)).version;
    const items = (qty: number) => [{ invoiceItemId: line.id, qty, restock: false }];
    await returns.create(businessId, id, actor, {
      expectedVersion: await version(), items: items(1.5), requestId: randomUUID(), reason: 'Retur',
      confirmedRefundAmount: 300, refundMethod: 'transfer',
    });
    const prior = await db.salesReturn.findFirstOrThrow({ where: { invoiceId: id } });
    await returns.revise(businessId, id, prior.id, actor, {
      expectedVersion: await version(), items: items(1), requestId: randomUUID(), reason: 'Salah jumlah',
      confirmedRefundDelta: -100,
    });
    const replacement = await db.salesReturn.findFirstOrThrow({ where: { invoiceId: id, reversedAt: null } });
    await returns.revise(businessId, id, replacement.id, actor, {
      expectedVersion: await version(), items: [], requestId: randomUUID(), reason: 'Batal',
      confirmedRefundDelta: -200,
    });
    await db.salesReturn.update({ where: { id: prior.id }, data: { createdAt: originalDate, reversedAt: replacementDate } });
    await db.salesReturn.update({ where: { id: replacement.id }, data: { createdAt: replacementDate, reversedAt: cancellationDate } });
    for (const period of [january, february, march, april]) {
      expect((await costs.list(businessId, actor, period)).total).toBe(1);
      expect((await reports.getProfitLoss(businessId, period)).missingInvoiceCount).toBe(1);
    }
    const state = await detail(id);
    expect(state.returnCount).toBe(0);
    const result = await save(id, draftInput(state.version, line.id, 5));
    expect(result.after).toMatchObject({ netSales: 300, totalCost: 8, grossProfit: 292, missingCostCount: 0 });
    const allocated = await db.salesReturnItem.findMany({
      where: { invoiceItemId: line.id }, orderBy: { salesReturn: { createdAt: 'asc' } }, select: { costAmount: true },
    });
    expect(allocated).toEqual([{ costAmount: '8' }, { costAmount: '5' }]);
    for (const [period, revenue, costOfGoodsSold, refund] of [
      [january, 300, 8, 0], [february, -300, -8, 300], [march, 100, 3, -100], [april, 200, 5, -200],
    ] as const) {
      expect(await reports.getProfitLoss(businessId, period)).toMatchObject({
        revenue, costOfGoodsSold, returns: refund, customerRefunds: refund, missingInvoiceCount: 0,
      });
      expect(await reports.getCashFlowStatement(businessId, period)).toMatchObject({
        netCashFlow: revenue, operatingActivities: { outflows: { customerRefunds: refund } },
      });
      expect(await reports.getRevenueReport(businessId, { startDate: period.from, endDate: period.to })).toMatchObject({
        summary: { count: 1, total: revenue }, invoices: [{ customerRefunds: refund }],
      });
    }
    expect(await reports.getProfitLoss(businessId, { to: originalDate.toISOString() })).toMatchObject({ revenue: 0, costOfGoodsSold: 0 });
    expect(await reports.getProfitLoss(businessId, { to: replacementDate.toISOString() })).toMatchObject({ revenue: 100, costOfGoodsSold: 3 });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 300, costOfGoodsSold: 8, customerRefunds: 0, returns: 0 });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({ assets: { cash: 300, receivables: 0 }, customerRefunds: 0 });
    expect((await reports.getGeneralLedger(businessId, april)).entries).toEqual([
      expect.objectContaining({ type: 'SALES_RETURN_REVERSAL', debit: 200 }),
      expect.objectContaining({ type: 'CUSTOMER_REFUND_REVERSAL', credit: 200 }),
    ]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(cancellationDate.getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 300, thisMonth: 200 });
      expect((await reports.getChartData(businessId, 4)).monthlyRevenue).toMatchObject([
        { revenue: 300 }, { revenue: -300 }, { revenue: 100 }, { revenue: 200 },
      ]);
    } finally { now.mockRestore(); }
  });

  it('preserves a later return rounding remainder when an earlier return was cancelled before backfill', async () => {
    const { id, items: [line] } = await sale();
    const version = async () => (await returns.list(businessId, id, actor)).version;
    const giveBack = async (qty: number) => returns.create(businessId, id, actor, {
      expectedVersion: await version(), items: [{ invoiceItemId: line.id, qty, restock: false }],
      requestId: randomUUID(), reason: 'Retur', confirmedRefundAmount: qty * 200, refundMethod: 'cash',
    });
    await giveBack(0.5);
    const original = await db.salesReturn.findFirstOrThrow({ where: { invoiceId: id } });
    await giveBack(0.5);
    await returns.revise(businessId, id, original.id, actor, {
      expectedVersion: await version(), items: [], requestId: randomUUID(), reason: 'Batal', confirmedRefundDelta: -100,
    });
    await giveBack(1);
    await save(id, draftInput((await detail(id)).version, line.id, 5));
    const rows = await db.salesReturn.findMany({
      where: { invoiceId: id }, orderBy: { returnNumber: 'asc' }, include: { items: true },
    });
    // 8 allocated as [3, 2, 3]. Removing the first 3 leaves the middle
    // return at 2, so the final unit must absorb 6 rather than 5.
    expect(rows.map(row => row.items[0].costAmount)).toEqual(['3', '2', '6']);
    expect(await readInvoiceMargin(db, id, businessId, actor)).toMatchObject({
      returnCount: 2, totalCost: 0, netSales: 0, missingCostCount: 0,
    });
  });
});
