import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { PosAdjustmentService, type Adjustment } from './pos-adjustment.service';
import { PosCostService } from './pos-cost.service';
import { PosService } from './pos.service';
import { DrawerService } from './drawer.service';

describe('Register receipt adjustments', () => {
  let dir: string, db: PrismaService, pos: PosService, adjust: PosAdjustmentService;
  let user: CurrentUserData, businessId: string, sessionId: string, productId: string;
  const shop = async () => {
    const email = randomUUID() + '@example.test';
    const row = await db.business.create({ data: { name: 'Kios', user: { create: { email, passwordHash: 'test' } } } });
    return { businessId: row.id, userId: row.userId, email, role: 'owner' as const };
  };
  const sale = () => pos.createTransaction(businessId, sessionId, {
    requestId: randomUUID(), taxPercent: 10, discount: 1, cashReceived: 300,
    items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
  });
  const stock = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const drawer = (name: string, amount = 0) => db.openingBalance.create({ data: {
    businessId, account: name, accountKey: name, kind: 'cash', date: new Date('2024-01-01'),
    currencyCode: 'IDR', currencyMinorUnit: 0, amount,
  } });
  const confirm = async (id: string, dto: Adjustment) => ({
    ...dto, reason: 'Salah input', requestId: randomUUID(), reviewVersion: (await adjust.preview(user, id, dto)).reviewVersion,
  });
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-pos-adjust-'));
    const datasourceUrl = 'file:' + join(dir, 'fixture.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    pos = new PosService(db);
    adjust = new PosAdjustmentService(db);
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    user = await shop();
    businessId = user.businessId;
    sessionId = (await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik' })).id;
    productId = (await db.product.create({ data: {
      businessId, name: 'Teh', trackStock: true, currentStock: 3, stockValue: '100', unitCost: 33, unitCostCurrencyCode: 'IDR',
    } })).id;
  });

  it('corrects amount and tender once, preserving the receipt, stock cost and original change in audit', async () => {
    const receipt = await sale();
    const item = receipt.items[0].id;
    const before = await adjust.detail(user, receipt.id);
    const input = await confirm(receipt.id, { mode: 'correct', paymentMethod: 'qris', discount: 5,
      items: [{ id: item, unitPrice: 110 }], taxPercent: 10 });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 219, expectedCash: 219 });
    const [one, two] = await Promise.all([adjust.save(user, receipt.id, input), adjust.save(user, receipt.id, input)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ beforeTotal: 219, afterTotal: 237, taxAmount: 22, paymentMethod: 'qris',
      items: [{ id: item, qty: 2, productName: 'Teh', beforeUnitPrice: 100, unitPrice: 110 }] });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 237, expectedCash: 0, totalTx: 1 });
    expect(await adjust.detail(user, receipt.id)).toMatchObject({
      sale: { id: receipt.id, receiptNumber: receipt.receiptNumber, cashReceived: null, changeAmount: null,
        items: [{ id: item, qty: 2, unitPrice: 110, amount: 220 }] },
      history: [{ reason: input.reason, requestId: input.requestId, beforePaymentMethod: 'cash', beforeTotal: 219, afterTotal: 237 }],
    });
    expect(await db.pOSTransactionItem.findUniqueOrThrow({ where: { id: item } })).toMatchObject({ costAmount: '67' });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(1);
    await expect(adjust.save(user, receipt.id, { ...input, discount: 9 })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.save(user, receipt.id, { ...input, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    const stale = { mode: 'void' as const, saleVersion: before.saleVersion };
    await expect(adjust.preview(user, receipt.id, stale)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects cross-shop, stale, matched, locked or invalid changes and replays an exact void', async () => {
    const { id } = await sale();
    await pos.closeSession(businessId, sessionId, 219);
    const input = await confirm(id, { mode: 'void' });
    await expect(adjust.detail(await shop(), id)).rejects.toMatchObject({ status: 404 });
    await expect(adjust.preview({ ...user, role: 'staff' }, id, input)).rejects.toMatchObject({ status: 403 });
    await expect(adjust.save(user, id, { ...input, reason: ' ' })).rejects.toMatchObject({ status: 400 });
    const entry = await db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Setoran',
      account: 'Bank', accountKey: 'bank', date: new Date(), amount: 219, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await db.posBankMatch.create({ data: { entryId: entry.id, allocations: { create: { transactionId: id } } } });
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    await db.posBankMatch.delete({ where: { entryId: entry.id } });
    const lock = (closedThrough: string | null) => db.business.update({ where: { id: businessId }, data: { closedThrough } });
    await lock(jakartaDateKey(new Date()).slice(0, 7));
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    await lock(null);
    const changed = await confirm(id, { mode: 'correct', paymentMethod: 'transfer' });
    await adjust.save(user, id, changed);
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    const retry = await confirm(id, { mode: 'void' });
    const result = await adjust.save(user, id, retry);
    expect(result).toMatchObject({ beforeTotal: 219, afterTotal: 0 });
    expect(await adjust.save(user, id, retry)).toEqual(result);
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 409 });
    expect(await db.pOSSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ totalSales: 0n, totalTx: 0 });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(2);
    expect((await adjust.detail(user, id)).history).toHaveLength(2);
  });

  it('refunds split quantities exactly once, rounding from original line totals and restoring the original cost', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 1, restock: true };
    const input = { mode: 'return' as const, items: [line] };
    for (const rows of [[], [line, line], [{ ...line, qty: 3 }], [{ ...line, qty: 0.5 }], [{ ...line, id: 'unknown' }]]) {
      await expect(adjust.preview(user, id, { ...input, items: rows })).rejects.toMatchObject({ status: 400 });
    }
    const first = await confirm(id, input);
    const [saved, replay] = await Promise.all([adjust.save(user, id, first), adjust.save(user, id, first)]);
    expect(saved).toEqual(replay);
    expect(saved).toMatchObject({ refund: 110, taxAmount: 10, afterTotal: 109 });
    await expect(adjust.save(user, id, { ...first, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'void' })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'correct', paymentMethod: 'qris' })).rejects.toMatchObject({ status: 409 });
    const second = await confirm(id, input);
    expect(await adjust.save(user, id, second)).toMatchObject({ refund: 109, taxAmount: 10, afterTotal: 0 });
    expect(await adjust.save(user, id, first)).toEqual(saved);
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 400 });
    expect(await adjust.detail(user, id)).toMatchObject({
      sale: { total: 219, hasReturns: true, refundedTotal: 219 },
      returned: [{ id: line.id, qty: 2 }],
    });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    const refunds = await db.pOSReturn.findMany({ where: { businessId } });
    expect(refunds).toHaveLength(2);
    expect(refunds.reduce((sum, r) => sum + BigInt(r.costAmount), 0n)).toEqual(67n);
    expect(refunds.every(r => r.sessionId === sessionId)).toBe(true);
  });

  it('rejects an underfunded cross-shift cash refund, then spends a top-up only once', async () => {
    const { id, items } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), items: [{ productId, productName: 'Teh', unitPrice: 150000 }],
    });
    await pos.closeSession(businessId, sessionId, 150000);
    const account = await drawer('Laci'), safe = await drawer('Brankas', 100000);
    const next = await pos.openSession(businessId, {
      cashierId: user.userId, cashierName: 'Pemilik', openingCash: 50000, drawerAccountId: account.id,
    });
    const input: Adjustment = { mode: 'return', items: [{ id: items[0].id, qty: 1, restock: true }] };
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 409, response: {
      code: 'INSUFFICIENT_CASH', available: 50000, required: 150000, shortage: 100000,
      currencyCode: 'IDR', currencyMinorUnit: 0, canTopUp: true,
    } });
    expect(await stock()).toMatchObject({ currentStock: 2 });
    expect(await db.pOSReturn.count({ where: { businessId } })).toBe(0);
    expect(await adjust.preview(user, id, { ...input, paymentMethod: 'transfer' })).toMatchObject({ refund: 150000 });
    await new DrawerService(db).save(user, next.id, { kind: 'in', amount: 100000, reason: 'Dana refund',
      requestId: randomUUID(), expectedVersion: next.shiftVersion, counterAccountId: safe.id });
    const saved = await confirm(id, input);
    await adjust.save(user, id, saved);
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ expectedCash: 0, refundCash: 150000 });
    await pos.closeSession(businessId, next.id, 0);
    expect(await adjust.save(user, id, saved)).toMatchObject({ refund: 150000 });
    expect(await db.pOSReturn.count({ where: { businessId } })).toBe(1);
    expect(await stock()).toMatchObject({ currentStock: 3 });
  });

  it('rejects a stale cash preview even if a second sale increased the balance', async () => {
    const { id, items } = await sale();
    const attempt = await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 2, restock: true }] });
    await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), items: [{ productName: 'Kopi', unitPrice: 100 }],
    });
    await expect(adjust.save(user, id, attempt)).rejects.toMatchObject({ status: 409 });
    expect(await stock()).toMatchObject({ currentStock: 1 });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ expectedCash: 319, refundCash: 0 });
  });

  it('serializes concurrent cash refunds on different tickets against the same float', async () => {
    const receipts = [];
    for (let i = 0; i < 2; i++) receipts.push(await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), paymentMethod: 'qris', items: [{ productId, productName: 'Teh', unitPrice: 100 }],
    }));
    await pos.closeSession(businessId, sessionId, 0);
    await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik', openingCash: 150 });
    const attempts = await Promise.all(receipts.map(r => confirm(r.id, {
      mode: 'return', paymentMethod: 'cash', items: [{ id: r.items[0].id, qty: 1, restock: true }],
    })));
    const results = await Promise.allSettled(receipts.map((r, i) => adjust.save(user, r.id, attempts[i])));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409, response: {
      code: 'INSUFFICIENT_CASH', available: 50, required: 100, shortage: 50, canTopUp: false,
    } } });
    expect(await stock()).toMatchObject({ currentStock: 2 });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ expectedCash: 50 });
    expect(await db.pOSReturn.count({ where: { businessId } })).toBe(1);
    expect(await db.auditLog.count({ where: { businessId, action: 'return' } })).toBe(1);
  });

  it('checks only the additional amount when increasing a refund in its original shift', async () => {
    const { id, items } = await sale();
    await pos.closeSession(businessId, sessionId, 219);
    const shift = await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik', openingCash: 150 });
    const line = { id: items[0].id, qty: 1, restock: true };
    await adjust.save(user, id, await confirm(id, { mode: 'return', items: [line] }));
    const returnId = (await adjust.detail(user, id)).latestReturn!.id;
    const change: Adjustment = { mode: 'reviseReturn', returnId, items: [{ ...line, qty: 2 }] };
    await expect(adjust.preview(user, id, change)).rejects.toMatchObject({ status: 409, response: {
      code: 'INSUFFICIENT_CASH', available: 40, required: 109, shortage: 69,
    } });
    await pos.closeSession(businessId, shift.id, 40);
    await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik', openingCash: 1000 });
    await expect(adjust.preview(user, id, change)).rejects.toMatchObject({ status: 409, response: {
      code: 'INSUFFICIENT_CASH', available: 40, required: 109, shortage: 69, canTopUp: false,
    } });
    expect((await adjust.detail(user, id)).latestReturn).toMatchObject({ id: returnId, total: 110 });
  });

  it('prevents reversing a cash sale used to fund another refund', async () => {
    const { id, items } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), paymentMethod: 'qris', items: [{ productId, productName: 'Teh', unitPrice: 100 }],
    });
    const cash = await sale();
    await adjust.save(user, id, await confirm(id, { mode: 'return', paymentMethod: 'cash',
      items: [{ id: items[0].id, qty: 1, restock: true }] }));
    for (const input of [{ mode: 'void' }, { mode: 'correct', paymentMethod: 'qris' }] as const) {
      await expect(adjust.preview(user, cash.id, input)).rejects.toMatchObject({ status: 409, response: {
        code: 'INSUFFICIENT_CASH', available: 119, required: 219, shortage: 100,
      } });
    }
    const supervisor = { ...await shop(), businessId, role: 'supervisor' as const };
    await db.businessMember.create({ data: {
      userId: supervisor.userId, businessId, role: 'supervisor', acceptedAt: new Date(),
    } });
    const denied = adjust.preview(supervisor, cash.id, { mode: 'void' });
    await expect(denied).rejects.toMatchObject({ status: 409 });
    await expect(denied).rejects.not.toHaveProperty('response.available');
    await expect(denied).rejects.not.toHaveProperty('response.sessionId');
  });

  it('compares minor units without rounding a shortage past the safe integer limit', async () => {
    await db.currency.create({ data: { code: 'EUR', name: 'Euro', symbol: '€', minorUnit: 2, symbolPosition: 'prefix' } });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'EUR' } });
    await db.product.update({ where: { id: productId }, data: { unitCostCurrencyCode: 'EUR' } });
    await pos.closeSession(businessId, sessionId, 0);
    const shift = await pos.openSession(businessId, {
      cashierId: user.userId, cashierName: 'Pemilik', openingCash: Number.MAX_SAFE_INTEGER,
    });
    const { id, items } = await pos.createTransaction(businessId, shift.id, {
      requestId: randomUUID(), paymentMethod: 'transfer',
      items: [{ productId, productName: 'Teh', unitPrice: 3002399751580331, qty: 3 }],
    });
    await expect(adjust.preview(user, id, { mode: 'return', paymentMethod: 'cash',
      items: [{ id: items[0].id, qty: 3, restock: true }] })).rejects.toMatchObject({ status: 409, response: {
        currencyCode: 'EUR', currencyMinorUnit: 2, available: 9007199254740991, required: '9007199254740993', shortage: 2,
      } });
  });

  it('refunds damaged goods in the current period without modifying a closed sale, cost, stock or old drawer', async () => {
    const { id, items } = await sale();
    await pos.closeSession(businessId, sessionId, 219);
    const update = await db.pOSTransaction.update({ where: { id }, data: { createdAt: new Date('2024-01-01') } });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2024-12' } });
    const input = { mode: 'return' as const, items: [{ id: items[0].id, qty: 2, restock: false }] };
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 409 });
    const save = await confirm(id, { ...input, paymentMethod: 'transfer' });
    expect(await adjust.save(user, id, save)).toMatchObject({ refund: 219, taxAmount: 20, afterTotal: 0 });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.pOSTransaction.findUnique({ where: { id } })).toEqual(update);
    expect(await db.pOSReturn.findFirst({ where: { businessId } })).toMatchObject({
      transactionId: id, total: 219n, costAmount: '0', sessionId: null, paymentMethod: 'transfer',
    });
    expect((await adjust.detail(user, id)).history).toMatchObject([{
      items: [{ ...input.items[0], productName: 'Teh', amount: 219 }],
    }]);
  });

  it('keeps the active refund and prior lines available for review without exposing private stock costs', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 2, restock: true };
    await adjust.save(user, id, await confirm(id, { mode: 'return', items: [line] }));
    const refund = await db.pOSReturn.findFirstOrThrow({ where: { businessId } });
    const detail = await adjust.detail(user, id);
    expect(detail).toMatchObject({ latestReturn: {
      id: refund.id, createdAt: refund.createdAt, paymentMethod: 'cash', closed: false, total: 219,
      items: [{ ...line, productName: 'Teh', amount: 219 }],
    } });
    expect(JSON.stringify(detail)).not.toContain('costAmount');
  });

  it('revises and then cancels a refund exactly once in its original drawer with rounded stock and cost', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 2, restock: true };
    const account = await drawer('Laci A');
    await adjust.save(user, id, await confirm(id, { mode: 'return', items: [line], cashAccountId: account.id }));
    const first = await db.pOSReturn.findFirstOrThrow({ where: { businessId } });
    await pos.closeSession(businessId, sessionId, 0);
    await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik' });
    const revision = { mode: 'reviseReturn' as const, returnId: first.id, items: [{ ...line, qty: 1 }] };
    const input = await confirm(id, revision);
    const [saved, replay] = await Promise.all([adjust.save(user, id, input), adjust.save(user, id, input)]);
    expect(saved).toEqual(replay);
    expect(saved).toMatchObject({ beforeTotal: 0, afterTotal: 109, refund: 110, beforeRefund: 219,
      returnId: first.id, beforeItems: [line], items: revision.items, cashAccountId: account.id });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
    const replacement = await db.pOSReturn.findFirstOrThrow({ where: { businessId, cancelledAt: null } });
    expect(replacement).toMatchObject({ replacesId: first.id, createdAt: first.createdAt, sessionId,
      cashAccountId: account.id, costAmount: '34', total: 110n, revisedAt: expect.any(Date) });
    expect(await db.pOSReturn.findUnique({ where: { id: first.id } })).toMatchObject({
      cancelledAt: replacement.revisedAt, total: 219n, costAmount: '67',
    });
    await expect(adjust.save(user, id, { ...input, returnId: replacement.id })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, revision)).rejects.toMatchObject({ status: 409 });
    const cancel = await confirm(id, { mode: 'cancelReturn', returnId: replacement.id });
    const result = await adjust.save(user, id, cancel);
    expect(result).toMatchObject({ beforeTotal: 109, afterTotal: 219, refund: 0, beforeRefund: 110, items: [] });
    expect(await adjust.save(user, id, cancel)).toEqual(result);
    expect(await adjust.detail(user, id)).toMatchObject({ latestReturn: null, returned: [], sale: { hasReturns: false },
      history: [{ mode: 'cancelReturn' }, { mode: 'reviseReturn' }, { mode: 'return' }] });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.stockMovement.count({ where: { businessId, kind: 'pos_return_correction' } })).toBe(2);
    await adjust.save(user, id, await confirm(id, { mode: 'void' }));
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
  });

  it.each(['debit', 'qris'])('locks a %s refund even if bank matching occurs after a cancellation preview', async kind => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 1, restock: true };
    await adjust.save(user, id, await confirm(id, { mode: 'return',
      paymentMethod: kind === 'debit' ? 'transfer' : 'qris', items: [line] }));
    const latest = (await adjust.detail(user, id)).latestReturn!;
    const cancel = await confirm(id, { mode: 'cancelReturn', returnId: latest.id });
    const entry = await db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Bank',
      account: 'Bank', accountKey: 'bank', date: new Date(), amount: 110, currencyCode: 'IDR', currencyMinorUnit: 0,
      direction: kind === 'debit' ? 'outgoing' : 'incoming' } });
    await db.posRefundAllocation.create({ data: { entryId: entry.id, returnId: latest.id, kind } });
    expect((await adjust.detail(user, id)).latestReturn).toMatchObject({ matched: true });
    await expect(adjust.save(user, id, cancel)).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'reviseReturn', returnId: latest.id,
      items: [{ ...line, restock: false }] })).rejects.toMatchObject({ status: 409 });
    expect((await stock()).currentStock).toBe(2);
    await db.posRefundAllocation.delete({ where: { returnId: latest.id } });
    await adjust.save(user, id, await confirm(id, { mode: 'cancelReturn', returnId: latest.id }));
    expect((await stock()).currentStock).toBe(1);
  });

  it('requires the latest active return, its original payment route, a real change and an open period', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 1, restock: true };
    const add = async () => adjust.save(user, id, await confirm(id, { mode: 'return', items: [line] }));
    await add();
    const first = (await adjust.detail(user, id)).latestReturn!;
    await add();
    const latest = (await adjust.detail(user, id)).latestReturn!;
    const revision = { mode: 'reviseReturn' as const, returnId: latest.id, items: [{ ...line, restock: false }] };
    const cancel = { mode: 'cancelReturn' as const, returnId: latest.id };
    for (const bad of [{ ...revision, cashAccountId: null }, { ...revision, paymentMethod: 'transfer' },
      { ...revision, items: [{ ...line, qty: 2 }] }, { ...cancel, items: [line] }, { ...cancel, returnId: '' }]) {
      await expect(adjust.preview(user, id, bad)).rejects.toMatchObject({ status: 400 });
    }
    await expect(adjust.preview(user, id, { ...cancel, returnId: first.id })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { ...revision, items: [line] })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview({ ...user, role: 'staff' }, id, cancel)).rejects.toMatchObject({ status: 403 });
    await expect(adjust.preview(await shop(), id, cancel)).rejects.toMatchObject({ status: 404 });
    expect(await adjust.save(user, id, await confirm(id, revision))).toMatchObject({ beforeRefund: 109, refund: 109 });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
    const replacement = (await adjust.detail(user, id)).latestReturn!;
    await adjust.save(user, id, await confirm(id, { ...cancel, returnId: replacement.id }));
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
    await db.pOSReturn.update({ where: { id: first.id }, data: { createdAt: new Date('2024-10-01') } });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2024-12' } });
    expect((await adjust.detail(user, id)).latestReturn).toMatchObject({ id: first.id, closed: true });
    await expect(adjust.preview(user, id, { ...cancel, returnId: first.id })).rejects.toMatchObject({ status: 409 });
  });

  it('rolls back a cancellation if the returned units are no longer available', async () => {
    const { id, items } = await sale();
    await adjust.save(user, id, await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 2, restock: true }] }));
    const latest = (await adjust.detail(user, id)).latestReturn!;
    const input = await confirm(id, { mode: 'cancelReturn', returnId: latest.id });
    await sale();
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    expect((await adjust.detail(user, id)).latestReturn).toEqual(latest);
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.auditLog.count({ where: { businessId, action: 'cancelReturn' } })).toBe(0);
  });

  it('rejects a historical refund whose totals no longer match the returned quantities', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 1, restock: true };
    await adjust.save(user, id, await confirm(id, { mode: 'return', items: [line] }));
    const returnId = (await adjust.detail(user, id)).latestReturn!.id;
    await db.pOSReturn.update({ where: { id: returnId }, data: { costAmount: '33' } });
    await expect(adjust.preview(user, id, { mode: 'cancelReturn', returnId })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'reviseReturn', returnId,
      items: [{ ...line, qty: 2 }] })).rejects.toMatchObject({ status: 409 });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
  });

  it('handles free returns with no cash and blocks incomplete costs', async () => {
    const free = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), discount: 200, items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
    });
    const unknown = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), items: [{ productName: 'Kue', unitPrice: 100 }],
    });
    await pos.closeSession(businessId, sessionId, 100);
    const input = { mode: 'return' as const, items: [{ id: free.items[0].id, qty: 2, restock: true }] };
    const save = await confirm(free.id, input);
    expect(await adjust.save(user, free.id, save)).toMatchObject({ refund: 0, taxAmount: 0 });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    await expect(adjust.preview(user, unknown.id, { ...input, items: [{ id: unknown.items[0].id, qty: 1, restock: true }] }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('keeps both line and basket discounts nonnegative for tiny split refunds, including a settled receipt', async () => {
    const { id, items } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), discount: 1, paymentMethod: 'qris', taxPercent: 100,
      items: [{ productId, productName: 'Teh', qty: 3, unitPrice: 1, discount: 1 }],
    });
    const entry = await db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Setoran',
      account: 'Bank', accountKey: 'bank', date: new Date(), amount: 2, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await db.posBankMatch.create({ data: { entryId: entry.id, allocations: { create: { transactionId: id } } } });
    const returns = [];
    for (const restock of [true, false, true]) {
      const input = await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 1, restock }] });
      returns.push(await adjust.save(user, id, input));
    }
    expect(returns).toMatchObject([
      { refund: 0, taxAmount: 0, discount: 1 },
      { refund: 2, taxAmount: 1, discount: 0 },
      { refund: 0, taxAmount: 0, discount: 1 },
    ]);
    expect(await db.posBankAllocation.findUnique({ where: { transactionId: id } })).toMatchObject({ entryId: entry.id });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
  });

  it('reverses the IDR cost reviewed by the owner when the physical stock carries a USD cost', async () => {
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' } });
    await db.product.update({ where: { id: productId }, data: { unitCostCurrencyCode: 'USD' } });
    const { id, items } = await sale();
    const costs = new PosCostService(db);
    const { reviewVersion } = (await costs.list(user, {})).receipts[0];
    await costs.save(user, id, { reviewVersion, requestId: randomUUID(), reason: 'Biaya dalam rupiah',
      items: [{ id: items[0].id, unitCost: 75 }] });
    const input = await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 2, restock: true }] });
    await adjust.save(user, id, input);
    expect(await stock()).toMatchObject({ unitCostCurrencyCode: 'USD', currentStock: 3, stockValue: '100' });
    expect(await db.pOSReturn.findFirst({ where: { businessId } })).toMatchObject({ currencyCode: 'IDR', costAmount: '150' });
  });

  it('uses the sale shift for correcting cash and the active shift for refunds, without allowing a different drawer', async () => {
    const a = await drawer('Laci A'), b = await drawer('Laci B');
    await db.pOSSession.update({ where: { id: sessionId }, data: { drawerAccountId: a.id } });
    const { id, items } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), paymentMethod: 'qris', items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
    });
    await pos.closeSession(businessId, sessionId, 0);
    const shift = await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik', openingCash: 200 });
    await db.pOSSession.update({ where: { id: shift.id }, data: { drawerAccountId: b.id } });
    expect(await adjust.detail(user, id)).toMatchObject({ saleDrawerAccountId: a.id, refundDrawerAccountId: b.id });
    const change = { mode: 'correct' as const, paymentMethod: 'cash', cashReceived: 200 };
    await expect(adjust.preview(user, id, { ...change, cashAccountId: b.id })).rejects.toMatchObject({ status: 409 });
    expect(await adjust.save(user, id, await confirm(id, change))).toMatchObject({ cashAccountId: a.id });
    const lines = [{ id: items[0].id, qty: 1, restock: true }];
    const refund = { mode: 'return' as const, items: lines };
    await expect(adjust.preview(user, id, { ...refund, cashAccountId: a.id })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { ...refund, paymentMethod: 'transfer', cashAccountId: b.id }))
      .rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'correct', paymentMethod: 'qris', cashAccountId: b.id }))
      .rejects.toMatchObject({ status: 409 });
    expect(await adjust.save(user, id, await confirm(id, refund))).toMatchObject({ cashAccountId: b.id });
    const original = await db.pOSReturn.findFirstOrThrow({ where: { businessId, cancelledAt: null } });
    expect(original).toMatchObject({ sessionId: shift.id, cashAccountId: b.id, total: 100n });
    const revision = { mode: 'reviseReturn' as const, returnId: original.id, items: [{ ...lines[0], qty: 2 }] };
    await adjust.save(user, id, await confirm(id, revision));
    expect(await db.pOSReturn.findFirst({ where: { businessId, cancelledAt: null } })).toMatchObject({
      sessionId: shift.id, cashAccountId: b.id, total: 200n,
    });
  });

  it('allows an active supervisor to void or refund peers without reading account IDs or other actors’ adjustments', async () => {
    const { id, items } = await sale();
    const supervisor = { ...await shop(), businessId, role: 'supervisor' as const };
    const a = await drawer('Pribadi'), b = await drawer('Sif supervisor');
    const account = await confirm(id, { mode: 'correct', paymentMethod: 'cash', cashAccountId: a.id });
    await adjust.save(user, id, account);
    await expect(adjust.detail(supervisor, id)).rejects.toMatchObject({ status: 403 });
    const member = await db.businessMember.create({ data: {
      userId: supervisor.userId, businessId, role: 'supervisor', acceptedAt: new Date(),
    } });
    const detail = await adjust.detail(supervisor, id);
    expect(detail).toMatchObject({ sale: { cashAccountId: null }, history: [], latestReturn: null });
    expect(JSON.stringify(detail)).not.toContain(a.id);
    const refund = { mode: 'return' as const, items: [{ id: items[0].id, qty: 1, restock: true }] };
    await expect(adjust.preview(supervisor, id, { ...refund, cashAccountId: a.id })).rejects.toMatchObject({ status: 403 });
    await expect(adjust.preview(supervisor, id, account)).rejects.toMatchObject({ status: 403 });
    await expect(adjust.preview(supervisor, id, refund)).rejects.toMatchObject({ status: 409 });
    const shift = await db.pOSSession.create({ data: {
      businessId, cashierId: supervisor.userId, cashierName: 'Supervisor', drawerAccountId: b.id, openingCash: 110,
      currencyCode: 'IDR', currencyMinorUnit: 0,
    } });
    const preview = await adjust.preview(supervisor, id, refund);
    const save = { ...refund, requestId: randomUUID(), reviewVersion: preview.reviewVersion, reason: 'Rusak' };
    expect(preview.cashAccountId).toBeNull();
    expect(await adjust.save(supervisor, id, save)).toEqual(preview);
    expect(await adjust.save(supervisor, id, save)).toEqual(preview);
    const active = await db.pOSReturn.findFirstOrThrow({ where: { businessId, cancelledAt: null } });
    expect(active).toMatchObject({ cashAccountId: b.id, sessionId: shift.id });
    const record = await adjust.detail(supervisor, id);
    expect(record).toMatchObject({ latestReturn: null, history: [{ mode: 'return', cashAccountId: null }] });
    expect(JSON.stringify(record)).not.toContain(b.id);
    expect((await adjust.detail(user, id)).history).toHaveLength(2);
    for (const mode of ['reviseReturn', 'cancelReturn'] as const) {
      await expect(adjust.preview(supervisor, id, { mode, returnId: active.id })).rejects.toMatchObject({ status: 403 });
    }
    const another = await sale();
    const voidPreview = await adjust.preview(supervisor, another.id, { mode: 'void' });
    await adjust.save(supervisor, another.id, { mode: 'void', requestId: randomUUID(),
      reviewVersion: voidPreview.reviewVersion, reason: 'Duplikat' });
    expect((await adjust.detail(user, another.id)).sale.voidedAt).toBeInstanceOf(Date);
    await db.businessMember.update({ where: { id: member.id }, data: { role: 'cashier' } });
    await expect(adjust.save(supervisor, id, save)).rejects.toMatchObject({ status: 403 });
    await expect(adjust.detail({ ...supervisor, role: 'cashier' }, id)).rejects.toMatchObject({ status: 403 });
  });

  it('previews tender-only and account-only corrections and preserves the original private names after renaming', async () => {
    const first = await drawer('Laci A'), second = await drawer('Laci B');
    const { id } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), cashReceived: 300, cashAccountId: first.id,
      items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
    });
    const tender = { mode: 'correct' as const, paymentMethod: 'cash', cashReceived: 500 };
    const tenderChange = { beforeCashReceived: 300, cashReceived: 500, beforeChangeAmount: 100, changeAmount: 300,
      beforeTotal: 200, afterTotal: 200, beforeAccountName: 'Laci A', accountName: 'Laci A' };
    expect(await adjust.preview(user, id, tender)).toMatchObject(tenderChange);
    await adjust.save(user, id, await confirm(id, tender));
    const move = { mode: 'correct' as const, paymentMethod: 'cash', cashAccountId: second.id };
    const accountChange = { beforeAccountName: 'Laci A', accountName: 'Laci B', beforeCashAccountId: first.id,
      cashAccountId: second.id, beforeCashReceived: 500, cashReceived: 500, beforeTotal: 200, afterTotal: 200 };
    expect(await adjust.preview(user, id, move)).toMatchObject(accountChange);
    await adjust.save(user, id, await confirm(id, move));
    await db.openingBalance.update({ where: { id: first.id }, data: { account: 'Kantor' } });
    const { sale: ticket, history } = await adjust.detail(user, id);
    expect(history).toMatchObject([accountChange, tenderChange]);
    expect(JSON.stringify(ticket)).not.toContain('Laci');
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 200, expectedCash: 200 });
  });
});
