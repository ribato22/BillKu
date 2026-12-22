import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from './reports.service';
import { cashBook } from './cash-book';
import { AuditService } from '../audit/audit.service';
import { ProductsService } from '../products/products.service';
import { moveStock } from '../products/stock-ledger';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { captureIssuedCosts, readInvoiceMargin } from '../invoices/invoice-margin';
import { SalesReturnsService } from '../invoices/sales-returns.service';
import { DeliveryNotesService } from '../delivery-notes/delivery-notes.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { finishPendingPayment } from '../payment-gateway/pending-payment';

describe('receivables across reports', () => {
  const day = 86_400_000;
  let directory: string;
  let db: PrismaService;
  let reports: ReportsService;
  let receivables: ReceivablesService;
  let businessId: string;
  let customerId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-reports-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl },
      stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: {
      code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix',
    } });
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' } });
    const business = await db.business.create({ data: {
      name: 'Usaha Uji', user: { create: { email: 'reports@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    customerId = customer.id;
    receivables = new ReceivablesService(db);
    reports = new ReportsService(db, receivables);
  }, 30000);

  beforeEach(async () => {
    await db.purchaseOrder.deleteMany();
    await db.openingBalance.deleteMany();
    await db.creditNote.deleteMany();
    await db.invoice.deleteMany();
    await db.product.deleteMany();
    await db.expense.deleteMany();
  });

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function createInvoice(
    number: string, status: InvoiceStatus, total: number, daysOverdue: number, payment?: number,
    owner = { businessId, customerId },
  ) {
    const todayInJakarta = Math.floor((Date.now() + 7 * 3_600_000) / day);
    const dueDate = new Date((todayInJakarta - daysOverdue) * day);
    return db.invoice.create({ data: {
      ...owner, invoiceNumber: number, publicId: number, issueDate: dueDate, dueDate,
      status, currencyCode: 'IDR', currencyMinorUnit: 0, total,
      payments: payment ? { create: { amount: payment, date: new Date(), currencyCode: 'IDR', method: 'transfer' } } : undefined,
    } });
  }

  it('keeps an older cash payment in its original account and month after a new installment, correction and cancellation', async () => {
    const purchases = new PurchaseOrdersService(db);
    const orderDate = new Date('2025-01-31T16:59:59.999Z');
    const account = await db.openingBalance.create({ data: { businessId, currencyCode: 'IDR', currencyMinorUnit: 0,
      kind: 'cash', account: 'Laci', accountKey: 'laci', date: orderDate, amount: 500000 } });
    const order = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Lama', orderNumber: 'PO-LAMA',
      orderDate, paymentTerms: 'credit', status: 'received', receivedAmount: 500000, paidAmount: 200000,
      legacyCashAccountId: account.id } });
    const check = async (to: string, paid: number) => {
      const sheet = await reports.getBalanceSheet(businessId, 'IDR', to);
      expect(sheet).toMatchObject({ assets: { cash: 500000 - paid }, liabilities: { supplierPayables: 500000 - paid },
        supplierPayments: paid });
      const book = await cashBook(db, businessId, sheet, new Date(new Date(sheet.asOf).getTime() + 1));
      expect(book).toMatchObject({ difference: 0, accounts: [{ book: { balance: 300000, entries: [
        { id: order.id, kind: 'legacyPurchase', date: '2025-01-31', amount: -200000 },
      ] } }], unassigned: { balance: 200000 - paid } });
      expect(await reports.getCashFlowStatement(businessId, { to })).toMatchObject({ netCashFlow: -paid });
      expect((await reports.getGeneralLedger(businessId, { to })).summary.balance).toBe(500000 - paid);
    };
    await check('2025-01-31', 200000);
    const input = { date: '2025-02-01', amount: 100000, expectedRemainingAmount: 300000, requestId: crypto.randomUUID() };
    const paid = await purchases.paySupplier(businessId, order.id, input);
    await purchases.paySupplier(businessId, order.id, input);
    expect(paid).toMatchObject({ remainingAmount: 200000, legacyPaymentAmount: 200000 });
    expect(await purchases.payables(businessId)).toMatchObject([
      { remainingAmount: 200000, orders: [{ id: order.id, legacyPaymentAmount: 200000 }] },
    ]);
    await check('2025-01-31', 200000);
    await check('2025-02-01', 300000);
    const installment = paid.payments.find(p => p.kind === 'installment')!;
    for (const [expectedRevision, expectedRemainingAmount, actualAmount, date] of [
      [0, 200000, 75000, '2025-02-02'], [1, 225000, 0, '2025-02-03'],
    ] as const) {
      await purchases.correctSupplierPayment(businessId, order.id, installment.id, {
        requestId: crypto.randomUUID(), reason: 'Cek ulang', expectedRevision, expectedRemainingAmount, actualAmount, date,
      });
    }
    await check('2025-01-31', 200000);
    await check('2025-02-01', 300000);
    await check('2025-02-02', 275000);
    await check('2025-02-03', 200000);
    expect(await reports.getCashFlowStatement(businessId, { from: '2025-02-01' })).toMatchObject({
      netCashFlow: 0, operatingActivities: { outflows: { transactionCount: 3 } },
    });
    const ledger = await reports.getGeneralLedger(businessId, { to: '2025-01-31' });
    expect(ledger.entries.filter(p => p.type === 'SUPPLIER_PAYMENT')).toMatchObject([
      { reference: 'PO-LAMA', date: orderDate.toISOString(), debit: 200000, description: expect.stringContaining('tanggal pesanan') },
    ]);
    expect(await db.supplierPayment.count({ where: { purchaseOrderId: order.id } })).toBe(3);
  });

  it('preserves an undated supplier payout through a refund claim and its partial settlement', async () => {
    const purchases = new PurchaseOrdersService(db);
    const order = await purchases.create(businessId, {
      vendorName: 'Toko', orderDate: '2025-01-01', paymentTerms: 'credit',
      items: [{ description: 'Kain', qty: 5, unitPrice: 100000 }],
    });
    const received = await purchases.receiveStock(businessId, order.id);
    await db.purchaseOrder.update({ where: { id: order.id }, data: { paidAmount: 200000 } });
    const paid = await purchases.paySupplier(businessId, order.id, {
      requestId: crypto.randomUUID(), amount: 100000, expectedRemainingAmount: 300000,
    });
    const line = paid.history[0].items[0];
    const returned = await purchases.returnPurchase(businessId, received.id, Number(line.id), {
      mode: 'refund', qty: 3, requestId: crypto.randomUUID(), reason: 'Rusak', expectedVersion: line.returnVersion,
    });
    expect(returned).toMatchObject({ legacyPaymentAmount: 200000, pendingRefundAmount: 100000 });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({ supplierPayments: 300000,
      assets: { cash: -300000, supplierRefundsDue: 100000 }, liabilities: { supplierPayables: 0 } });
    const claim = returned.returns[0];
    const refunded = await purchases.settleReturn(businessId, order.id, claim.id, {
      requestId: crypto.randomUUID(), amount: 40000, date: jakartaDateKey(new Date()),
      expectedVersion: claim.settlementVersion, refundMethod: 'cash',
    });
    expect(refunded).toMatchObject({ legacyPaymentAmount: 200000, pendingRefundAmount: 60000 });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({ supplierPayments: 260000,
      assets: { cash: -260000, supplierRefundsDue: 60000 }, liabilities: { supplierPayables: 0 } });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: -260000,
      operatingActivities: { outflows: { supplierPayments: 300000 }, inflows: { supplierRefunds: 40000 } } });
  });

  it('recognizes supplier debt on receipt, then counts a retried installment once in the correct currency and WIB month', async () => {
    const service = new PurchaseOrdersService(db);
    const product = await db.product.create({ data: { businessId, name: 'Barang', price: 60000, trackStock: true } });
    const po = await service.create(businessId, {
      vendorName: 'Toko', orderDate: '2025-01-01', paymentTerms: 'credit', dueDate: '2025-02-20',
      items: [{ productId: product.id, description: 'Barang', qty: 10, unitPrice: 50000 }],
    });
    const balance = () => reports.getBalanceSheet(businessId);
    expect((await balance()).liabilities.supplierPayables).toBe(0);
    await service.receiveStock(businessId, po.id);
    expect(await balance()).toMatchObject({ assets: { cash: 0, inventory: 500000 }, liabilities: { supplierPayables: 500000 }, equity: 0 });
    const dto = { requestId: crypto.randomUUID(), amount: 200000, expectedRemainingAmount: 500000 };
    const pay = () => service.paySupplier(businessId, po.id, dto);
    await pay();
    await pay();
    expect(await balance()).toMatchObject({ assets: { cash: -200000, inventory: 500000 }, liabilities: { supplierPayables: 300000, total: 300000 }, equity: 0 });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({ assets: { cash: 0 }, liabilities: { supplierPayables: 0 } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      totalExpenses: 0, costOfGoodsSold: 0, grossProfit: 0, netProfit: 0,
    });
    await db.supplierPayment.updateMany({ where: { purchaseOrderId: po.id }, data: { date: new Date('2025-01-31T17:00:00Z') } });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    expect(await reports.getCashFlowStatement(businessId, { to: '2025-01-31' })).toMatchObject({ netCashFlow: 0 });
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: -200000, operatingActivities: { outflows: { transactionCount: 1, supplierPayments: 200000 } },
      monthlyBreakdown: [{ month: '2025-02', outflow: 200000 }],
    });
    expect((await reports.getGeneralLedger(businessId, feb)).entries).toMatchObject([{ type: 'SUPPLIER_PAYMENT', debit: 200000 }]);
    try {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
      expect(await reports.getBalanceSheet(businessId, 'IDR')).toMatchObject({
        inventoryValuation: { applicable: true }, assets: { cash: -200000, inventory: 500000 },
        liabilities: { supplierPayables: 300000 }, equity: 0,
      });
    } finally {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    }
  });

  it('shows signed supplier corrections once on their own WIB dates without altering profit or inventory', async () => {
    const purchases = new PurchaseOrdersService(db);
    const item = await db.product.create({ data: { businessId, name: 'Buku', trackStock: true, price: 600 } });
    const order = await purchases.create(businessId, {
      vendorName: 'Toko', orderDate: '2025-01-01', paymentTerms: 'credit', dueDate: '2025-02-20',
      items: [{ productId: item.id, description: item.name, qty: 1, unitPrice: 300 }],
    });
    await purchases.receiveStock(businessId, order.id);
    const original = await purchases.paySupplier(businessId, order.id, {
      requestId: crypto.randomUUID(), date: '2025-01-31', amount: 300, expectedRemainingAmount: 300,
    });
    for (const [expectedRevision, expectedRemainingAmount, actualAmount, date] of [
      [0, 0, 200, '2025-02-01'], [1, 100, 250, '2025-02-02'], [2, 50, 0, '2025-02-03'],
    ] as const) {
      const dto = { expectedRevision, expectedRemainingAmount, actualAmount, date, reason: 'Salah catat', requestId: crypto.randomUUID() };
      const correct = () => purchases.correctSupplierPayment(businessId, order.id, original.payments[0].id, dto);
      await correct();
      await correct();
    }
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    const ledger = await reports.getGeneralLedger(businessId, feb);
    expect(ledger.entries).toMatchObject([
      { type: 'SUPPLIER_REVERSAL', debit: 0, credit: 250, description: expect.stringContaining('Salah catat') },
      { type: 'SUPPLIER_CORRECTION', debit: 50, credit: 0, description: expect.stringContaining('Koreksi') },
      { type: 'SUPPLIER_CORRECTION', debit: 0, credit: 100, date: '2025-01-31T17:00:00.000Z' },
    ]);
    expect(ledger.summary).toMatchObject({ totalDebit: 50, totalCredit: 350, balance: 300 });
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: 300, operatingActivities: { inflows: { total: 0 }, outflows: { transactionCount: 3, supplierPayments: -300 } },
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: 0, monthlyBreakdown: [{ month: '2025-01', outflow: 300 }, { month: '2025-02', outflow: -300 }],
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 0, inventory: 300 }, liabilities: { supplierPayables: 300 },
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ totalExpenses: 0, costOfGoodsSold: 0, netProfit: 0 });
  });

  async function supplierReturn(mode: 'refund' | 'replacement') {
    const service = new PurchaseOrdersService(db);
    const product = await db.product.create({ data: { businessId, name: 'Kain', trackStock: true, price: 100 } });
    const credit = mode === 'refund';
    const { id } = await service.create(businessId, {
      vendorName: 'Produsen', orderDate: '2025-01-01', paymentTerms: credit ? 'credit' : 'cash',
      dueDate: credit ? '2025-02-28' : undefined,
      items: [{ productId: product.id, description: product.name, qty: 10, unitPrice: 50 }],
    });
    const received = await service.receiveStock(businessId, id);
    const order = credit ? await service.paySupplier(businessId, id, {
      requestId: crypto.randomUUID(), expectedRemainingAmount: 500, amount: 400,
    }) : received;
    const line = order.history[0].items[0];
    const request = { mode, qty: 4, requestId: crypto.randomUUID(), reason: 'Rusak', expectedVersion: line.returnVersion };
    const submit = () => service.returnPurchase(businessId, id, Number(line.id), request);
    const result = await submit();
    await submit();
    const claim = result.returns[0];
    const settlement = {
      requestId: crypto.randomUUID(), date: jakartaDateKey(new Date(Date.now())), expectedVersion: claim.settlementVersion,
      ...(credit ? { refundMethod: 'transfer', amount: 100 } : { qty: 4 }),
    };
    return { id, service, claim, settle: () => service.settleReturn(businessId, id, claim.id, settlement) };
  }

  it('reopens a supplier claim without booking a second expense or changing the original refund', async () => {
    const { id, service, claim, settle } = await supplierReturn('refund');
    const received = (await settle()).returns[0];
    const correct = (entry: typeof received, actualAmount: number) => {
      const dto = { requestId: crypto.randomUUID(), expectedVersion: entry.settlementVersion,
        reason: 'Salah membaca nominal', date: jakartaDateKey(new Date(Date.now())), actualAmount };
      return () => service.correctReturnSettlement(businessId, id, claim.id, entry.settlements[0].id, dto);
    };
    const reduce = correct(received, 20);
    const changed = await reduce();
    await reduce();
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -380, inventory: 300, supplierRefundsDue: 80, total: 0 },
      supplierPayments: 380, supplierRefunds: 20, liabilities: { supplierPayables: 0 }, equity: 0,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: -380, operatingActivities: { inflows: { supplierRefunds: 20 }, outflows: { supplierPayments: 400 } },
    });
    const increased = await correct(changed.returns[0], 60)();
    expect((await reports.getGeneralLedger(businessId)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'SUPPLIER_REFUND', credit: 100, debit: 0 }),
      expect.objectContaining({ type: 'SUPPLIER_REFUND_CORRECTION', credit: 0, debit: 80,
        description: expect.stringContaining('Salah membaca nominal') }),
      expect.objectContaining({ type: 'SUPPLIER_REFUND_CORRECTION', credit: 40, debit: 0 }),
    ]));
    await correct(increased.returns[0], 0)();
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -400, supplierRefundsDue: 100, total: 0 }, supplierRefunds: 0,
    });
    expect((await reports.getGeneralLedger(businessId)).summary.balance).toBe(-400);
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 0, totalExpenses: 0, netProfit: 0 });
  });

  it('separates a supplier debt reduction from a pending claim and recognizes cash once on confirmation', async () => {
    const { id, settle } = await supplierReturn('refund');
    const balance = () => reports.getBalanceSheet(businessId);
    expect(await balance()).toMatchObject({
      assets: { cash: -400, inventory: 300, supplierRefundsDue: 100, supplierReplacementsDue: 0, total: 0 },
      liabilities: { supplierPayables: 0 }, supplierPayments: 400, supplierRefunds: 0, equity: 0,
    });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      assets: { supplierRefundsDue: 0, supplierReplacementsDue: 0, cash: 0 }, supplierPayments: 0,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: -400, operatingActivities: { inflows: { total: 0, supplierRefunds: 0 } },
    });
    expect((await reports.getGeneralLedger(businessId)).entries).toMatchObject([{ type: 'SUPPLIER_PAYMENT', debit: 400 }]);
    await settle();
    await settle();
    expect(await balance()).toMatchObject({
      assets: { cash: -300, inventory: 300, supplierRefundsDue: 0, total: 0 },
      liabilities: { supplierPayables: 0 }, supplierPayments: 300, supplierRefunds: 100, equity: 0,
    });
    await db.supplierPayment.updateMany({ where: { purchaseOrderId: id, kind: 'installment' }, data: { date: new Date('2025-01-31T16:59:59.999Z') } });
    await db.supplierPayment.updateMany({ where: { purchaseOrderId: id, kind: 'supplier_refund' }, data: { date: new Date('2025-01-31T17:00:00Z') } });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: 100, operatingActivities: {
        inflows: { total: 100, supplierRefunds: 100, transactionCount: 1, byMethod: { supplierRefunds: 100 } },
        outflows: { total: 0, supplierPayments: 0, transactionCount: 0 },
      },
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: -300, monthlyBreakdown: [
        { month: '2025-01', outflow: 400, inflow: 0 }, { month: '2025-02', outflow: 0, inflow: 100 },
      ],
    });
    expect((await reports.getGeneralLedger(businessId, feb)).entries).toMatchObject([
      { type: 'SUPPLIER_REFUND', credit: 100, debit: 0, description: expect.stringContaining('Produsen') },
    ]);
    expect((await reports.getGeneralLedger(businessId)).summary).toMatchObject({ totalCredit: 100, totalDebit: 400, balance: -300 });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 0, totalExpenses: 0, netProfit: 0 });
  });

  it('transfers replacement value between inventory and a pending supplier claim without booking cash', async () => {
    const { settle } = await supplierReturn('replacement');
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -500, inventory: 300, supplierRefundsDue: 0, supplierReplacementsDue: 200, total: 0 },
      supplierPayments: 500, supplierRefunds: 0, liabilities: { supplierPayables: 0 }, equity: 0,
    });
    await settle();
    await settle();
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -500, inventory: 500, supplierRefundsDue: 0, supplierReplacementsDue: 0, total: 0 }, equity: 0,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: -500, operatingActivities: { inflows: { total: 0 }, outflows: { transactionCount: 1, supplierPayments: 500 } },
    });
    expect((await reports.getGeneralLedger(businessId)).entries).toMatchObject([{ type: 'SUPPLIER_PAYMENT', debit: 500 }]);
  });

  it('recognizes partial supplier refunds on their own WIB dates without double counting unsettled balances', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-31T16:59:59.999Z'));
    try {
      const { service, id, claim } = await supplierReturn('refund');
      const detailed = await createInvoice('HISTORICAL-DIGITS', 'paid', 0, 0);
      await db.invoice.update({ where: { id: detailed.id }, data: { currencyMinorUnit: 2 } });
      const part = {
        date: '2026-01-31', amount: 35, requestId: crypto.randomUUID(),
        expectedVersion: claim.settlementVersion, refundMethod: 'cash',
      };
      const order = await service.settleReturn(businessId, id, claim.id, part);
      await service.settleReturn(businessId, id, claim.id, part);
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        currencyMinorUnit: 2, supplierPayments: 36500, supplierRefunds: 3500, liabilities: { supplierPayables: 0 },
        assets: { cash: -36500, supplierRefundsDue: 6500, inventory: 30000, total: 0 }, equity: 0,
      });
      now.mockReturnValue(Date.parse('2026-01-31T17:00:00Z'));
      const rest = {
        date: '2026-02-01', amount: '65', requestId: crypto.randomUUID(),
        expectedVersion: order.returns[0].settlementVersion, refundMethod: 'transfer',
      };
      await service.settleReturn(businessId, id, claim.id, rest);
      await service.settleReturn(businessId, id, claim.id, part);
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        assets: { cash: -30000, supplierRefundsDue: 0, inventory: 30000, total: 0 }, supplierRefunds: 10000,
      });
      expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
        netCashFlow: -30000, monthlyBreakdown: [
          { month: '2026-01', inflow: 3500, outflow: 40000 }, { month: '2026-02', inflow: 6500, outflow: 0 },
        ],
      });
      const feb = { from: '2026-02-01', to: '2026-02-28' };
      expect((await reports.getGeneralLedger(businessId, feb)).entries).toMatchObject([
        { type: 'SUPPLIER_REFUND', date: '2026-01-31T17:00:00.000Z', credit: 6500, debit: 0 },
      ]);
      expect((await reports.getCashFlowStatement(businessId, feb)).operatingActivities.inflows).toMatchObject({
        supplierRefunds: 6500, total: 6500, transactionCount: 1,
      });
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 0, thisMonth: 0 });
      expect((await reports.getProfitLoss(businessId)).netProfit).toBe(0);
    } finally { now.mockRestore(); }
  });

  it('keeps only remaining replacement quantities as assets and treats returned replacements as new claims', async () => {
    const { id, service, claim } = await supplierReturn('replacement');
    const date = jakartaDateKey(new Date());
    const part = { date, qty: 1, requestId: crypto.randomUUID(), expectedVersion: claim.settlementVersion };
    const partial = await service.settleReturn(businessId, id, claim.id, part);
    await service.settleReturn(businessId, id, claim.id, part);
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -500, inventory: 350, supplierReplacementsDue: 150, supplierRefundsDue: 0, total: 0 },
    });
    const receipt = partial.returns[0].settlements[0];
    const again = await service.returnPurchase(businessId, id, Number(claim.receiptItemId), {
      requestId: crypto.randomUUID(), expectedVersion: receipt.returnVersion, sourceSettlementId: receipt.id,
      qty: 1, mode: 'refund', reason: 'Barang pengganti rusak',
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -500, inventory: 300, supplierReplacementsDue: 150, supplierRefundsDue: 50, total: 0 },
    });
    const refund = again.returns.find(row => row.mode === 'refund')!;
    const refunded = await service.settleReturn(businessId, id, refund.id, {
      requestId: crypto.randomUUID(), expectedVersion: refund.settlementVersion, amount: 50, refundMethod: 'transfer', date,
    });
    const pending = refunded.returns.find(row => row.id === claim.id)!;
    await service.settleReturn(businessId, id, claim.id, {
      requestId: crypto.randomUUID(), expectedVersion: pending.settlementVersion, qty: 3, date,
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: -450, inventory: 450, supplierReplacementsDue: 0, supplierRefundsDue: 0, total: 0 }, equity: 0,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: -450 });
  });

  it('uses recorded acquisition costs for stocked units and identifies incomplete valuations', async () => {
    const products = new ProductsService(db, new AuditService(db));
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const stock = { price: 100_000, trackStock: true, currentStock: 3 };
    const known = await products.create(businessId, userId, { ...stock, name: 'Known', unitCost: 70_000 });
    const legacy = await products.create(businessId, userId, { ...stock, name: 'Legacy' });
    await products.create(businessId, userId, { ...stock, name: 'Gift', unitCost: 0 });
    await products.create(businessId, userId, { ...stock, name: 'Out of stock', currentStock: 0 });
    await products.create(businessId, userId, { ...stock, name: 'Service', trackStock: false });
    const another = await db.business.create({ data: {
      name: 'Other inventory', user: { create: { email: 'other-inventory@example.test', passwordHash: 'fixture' } },
    } });
    await products.create(another.id, another.userId, { ...stock, name: 'Other', unitCost: 40_000 });

    expect(known).toMatchObject({ price: 100_000, unitCost: 70_000, unitCostCurrencyCode: 'IDR' });
    expect(legacy).toMatchObject({ unitCost: null, unitCostCurrencyCode: null });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { inventory: 210_000, total: 210_000 }, equity: 210_000,
      inventoryValuation: { basis: 'unitCost', applicable: true, missingCostCount: 1 },
    });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      assets: { inventory: 0 }, inventoryValuation: { applicable: false, missingCostCount: 0 },
    });
    await products.update(businessId, known.id, { price: 200_000 });
    expect(await products.findOne(businessId, known.id)).toMatchObject({ price: 200_000, unitCost: 70_000 });
    await expect(products.update(businessId, known.id, { unitCost: 500, unitCostCurrencyCode: 'ZZZ' }))
      .rejects.toThrow('Mata uang harga perolehan');
    await products.update(businessId, legacy.id, { unitCost: 0 });
    expect((await reports.getBalanceSheet(businessId)).inventoryValuation.missingCostCount).toBe(0);

    try {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
      expect(await products.update(businessId, known.id, { unitCost: 75_000, unitCostCurrencyCode: 'IDR' }))
        .toMatchObject({ unitCost: 75_000, unitCostCurrencyCode: 'IDR' });
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        assets: { inventory: 0 }, inventoryValuation: { applicable: true, missingCostCount: 3 },
      });
      await products.update(businessId, known.id, { unitCost: 150, unitCostCurrencyCode: 'USD' });
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        currencyMinorUnit: 2, assets: { inventory: 450 }, inventoryValuation: { missingCostCount: 2 },
      });
      expect(await products.update(businessId, known.id, { unitCost: null })).toMatchObject({
        unitCost: null, unitCostCurrencyCode: null,
      });
    } finally {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    }
  });

  it('reports the unpaid part of an installment invoice and the actual cash collected', async () => {
    const invoice = await createInvoice('PARTIAL', 'partial', 1_000_000, 9, 400_000);
    await createInvoice('DRAFT', 'draft', 2_000_000, 9);
    const summary = await receivables.getSummary(businessId);
    const dashboard = await reports.getDashboard(businessId);
    const aging = await reports.getAgingReport(businessId);
    const { buckets } = await receivables.getAging(businessId);
    const chart = await reports.getChartData(businessId, 1);
    const balance = await reports.getBalanceSheet(businessId);
    expect(dashboard.revenue.outstanding).toBe(600_000);
    expect(await reports.getRecentInvoices(businessId)).toContainEqual(expect.objectContaining({
      id: invoice.id, status: 'partial', total: 1_000_000, remaining: 600_000,
    }));
    expect(summary).toMatchObject({
      totalOutstanding: 600_000, totalOverdue: 600_000, totalCurrent: 0, invoiceCount: 1, customerCount: 1,
      topDebtors: [{ customerId, customerName: 'Pelanggan', invoiceCount: 1, remainingAmount: 600_000, oldestDueDate: invoice.dueDate }],
    });
    expect(aging.summary.days1_30).toBe(600_000);
    expect(aging.aging.days1_30).toEqual([expect.objectContaining({ id: invoice.id, total: 1_000_000, remaining: 600_000 })]);
    expect(buckets[1]).toMatchObject({ count: 1, totalAmount: 600_000, invoiceIds: [invoice.id] });
    expect(chart.topDebtors).toEqual([{ id: customerId, name: 'Pelanggan', total: 600_000 }]);
    expect(balance.assets).toMatchObject({ cash: 400_000, receivables: 600_000 });

    await db.invoice.update({ where: { id: invoice.id }, data: {
      status: 'paid', payments: { create: { amount: 600_000, date: new Date(), currencyCode: 'IDR', method: 'transfer' } },
    } });
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 1_000_000, receivables: 0 });
    expect((await receivables.getSummary(businessId)).invoiceCount).toBe(0);
    expect(await reports.getRecentInvoices(businessId)).toContainEqual(expect.objectContaining({
      id: invoice.id, status: 'paid', total: 1_000_000, remaining: 0,
    }));
  });

  it('separates the posted balance from collectible CSV amounts until a held payment posts once', async () => {
    const invoice = await createInvoice('PENDING', 'partial', 1_250_000, 4, 500_000);
    const paidAt = new Date();
    const link = await db.paymentLink.create({ data: {
      invoice: { connect: { id: invoice.id } },
      config: { create: { businessId, provider: 'MIDTRANS', serverKey: 'test' } },
      externalId: 'pending', amount: 750_000, expiresAt: paidAt, paidAt, status: 'PAID', paymentUrl: 'https://example.test/pay',
      pendingPayment: { create: { externalId: 'pending', paidAt, amount: 750_000, isSandbox: true } },
    }, include: { config: true } });
    expect(await reports.getRecentInvoices(businessId)).toMatchObject([{
      id: invoice.id, status: 'partial', total: 1_250_000, remaining: 750_000, pendingPosting: true,
    }]);
    const sent = await createInvoice('HELD-SENT', 'sent', 700, 1);
    await db.paymentLink.create({ data: {
      invoiceId: sent.id, configId: link.configId, amount: 700, paidAt, expiresAt: paidAt, status: 'PAID',
      externalId: 'pending-2', paymentUrl: 'https://example.test/pay-2',
      pendingPayment: { create: { externalId: 'pending-2', paidAt, amount: 700, isSandbox: true } },
    } });
    await createInvoice('DRAFT', 'draft', 123, 1);
    const all = await reports.exportInvoicesCSV(businessId);
    expect(all).toMatchObject({ count: 3, pendingCount: 2 });
    expect(all.csv).toContain('"500000","0","","0","500000","750000","0","yes"');
    expect(all.csv).toContain('"0","0","","0","0","700","0","yes"');
    expect(all.csv).toContain('"0","0","123","0","0","123","0","no"');
    for (const status of ['sent', 'partial']) {
      expect(await reports.exportInvoicesCSV(businessId, { status })).toMatchObject({ count: 1, pendingCount: 1 });
    }
    for (const status of ['overdue', 'open']) {
      expect(await reports.exportInvoicesCSV(businessId, { status })).toMatchObject({ count: 0, pendingCount: 0 });
    }
    expect(await reports.exportInvoicesCSV(businessId, { search: 'draft' })).toMatchObject({ count: 1, pendingCount: 0 });
    expect(await reports.exportInvoicesCSV(businessId, { search: 'PeNdInG' })).toMatchObject({ count: 1, pendingCount: 1 });
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const verified = { status: 'paid' as const, currency: 'IDR', externalId: 'pending', paidAt, paidAmount: 750_000 };
    for (let i = 0; i < 2; i++) await db.$transaction(tx => finishPendingPayment(tx, businessId, userId, link, verified));
    const settled = await reports.exportInvoicesCSV(businessId, { status: 'paid' });
    expect(settled).toMatchObject({ count: 1, pendingCount: 0 });
    expect(settled.csv).toContain('"1250000","0","0","0","1250000","0","0","no"');
    expect(await reports.exportInvoicesCSV(businessId)).toMatchObject({ count: 3, pendingCount: 1 });
  });

  it('keeps invoices due today current and excludes legacy fully covered balances even with an open status', async () => {
    await createInvoice('DUE-TODAY', 'sent', 80_000, 0);
    await createInvoice('COVERED', 'partial', 100_000, 20, 120_000);
    expect(await reports.getRecentInvoices(businessId)).toContainEqual(expect.objectContaining({
      invoiceNumber: 'COVERED', status: 'partial', remaining: 0,
    }));
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({ totalCurrent: 80_000, totalOverdue: 0, totalOutstanding: 80_000, invoiceCount: 1, overdueCount: 0 });
    expect((await reports.getDashboard(businessId)).invoices.overdue).toBe(0);
    expect((await reports.getAgingReport(businessId)).summary.current).toBe(80_000);
    expect((await receivables.getAging(businessId)).buckets.every(bucket => bucket.count === 0)).toBe(true);
  });

  it('drills down all five aging groups on the Jakarta date and keeps the original four-bucket response', async () => {
    // At 17:00 UTC, Jakarta has just moved to 5 December.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T17:00:00.000Z'));
    try {
      for (const days of [-1, 0, 1, 6, 7, 14, 15, 30, 31]) {
        await createInvoice('AGE-' + days, 'sent', 1000, days);
      }
      const part = await createInvoice('AGE-1-B', 'partial', 1000, 1, 200);
      await db.creditNote.create({ data: {
        invoiceId: part.id, businessId, customerId, status: 'applied', appliedAmount: 150, total: 150,
        issueDate: new Date(), creditNoteNumber: 'AGING-CREDIT',
      } });
      await createInvoice('DRAFT-IGNORED', 'draft', 1000, 10);
      await createInvoice('PAID-IGNORED', 'paid', 1000, 10);
      await createInvoice('COVERED-IGNORED', 'partial', 1000, 10, 1000);
      const detailed = await receivables.getAging(businessId, 'IDR', true);
      const groups = detailed.groups!;
      expect(groups.map(group => [group.key, group.count, group.totalAmount, group.invoices.map(row => row.invoiceNumber)])).toEqual([
        ['current', 2, 2000, ['AGE-0', 'AGE--1']], ['days1_6', 3, 2650, ['AGE-6', 'AGE-1', 'AGE-1-B']],
        ['days7_14', 2, 2000, ['AGE-14', 'AGE-7']], ['days15_30', 2, 2000, ['AGE-30', 'AGE-15']],
        ['days31_plus', 1, 1000, ['AGE-31']],
      ]);
      for (const group of groups) {
        expect(group.count).toBe(group.invoices.length);
        expect(BigInt(group.totalAmount)).toBe(group.invoices.reduce((sum, row) => sum + BigInt(row.remaining), 0n));
      }
      expect(groups[1].invoices[2]).toEqual({
        id: part.id, invoiceNumber: 'AGE-1-B', customerName: 'Pelanggan', dueDate: new Date('2026-12-04'),
        daysOverdue: 1, remaining: 650,
      });
      const original = await receivables.getAging(businessId, 'IDR');
      expect(original).not.toHaveProperty('groups');
      expect(detailed.buckets).toEqual(original.buckets);
      expect(original.buckets.map(b => b.label)).toEqual(['< 7 days', '7-14 days', '15-30 days', '> 30 days']);
      expect(original.buckets.map(b => b.invoiceIds)).toEqual(groups.slice(1).map(g => g.invoices.map(row => row.id)));
      expect(groups.reduce((sum, group) => sum + BigInt(group.totalAmount), 0n)).toBe(BigInt((await receivables.getSummary(businessId)).totalOutstanding));
      clock.mockReturnValue(Date.parse('2026-12-04T16:59:59.999Z'));
      const beforeMidnight = await receivables.getAging(businessId, 'IDR', true);
      expect(beforeMidnight.groups![0].invoices).toContainEqual(expect.objectContaining({ id: part.id, daysOverdue: 0 }));
    } finally {
      clock.mockRestore();
    }
  });

  it('returns exact minor units when a group or an individual legacy balance exceeds safe JSON precision', async () => {
    await createInvoice('LARGE', 'sent', Number.MAX_SAFE_INTEGER, 3);
    await createInvoice('PLUS-TWO', 'sent', 2, 2);
    const other = await db.customer.create({ data: { businessId, name: 'Large legacy balance' } });
    const historical = await createInvoice('LEGACY-LARGE', 'sent', 0, 20, undefined, { businessId, customerId: other.id });
    await db.invoice.update({ where: { id: historical.id }, data: { total: 9007199254740995n } });
    expect(await reports.getRecentInvoices(businessId)).toContainEqual(expect.objectContaining({
      id: historical.id, remaining: '9007199254740995',
    }));
    const { groups, buckets } = await receivables.getAging(businessId, undefined, true);
    expect(groups![1].totalAmount).toBe('9007199254740993');
    expect(groups![1].invoices.map(row => row.remaining)).toEqual([Number.MAX_SAFE_INTEGER, 2]);
    expect(groups![3]).toMatchObject({
      totalAmount: '9007199254740995', invoices: [{ remaining: '9007199254740995' }],
    });
    expect(typeof buckets[0].totalAmount).toBe('number');
    expect((await receivables.getSummary(businessId)).topDebtors).toMatchObject([
      { customerId: other.id, remainingAmountExact: '9007199254740995' }, { customerId, remainingAmountExact: '9007199254740993' },
    ]);
    expect((await reports.getChartData(businessId)).topDebtors).toMatchObject([
      { id: other.id, total: '9007199254740995' }, { id: customerId, total: '9007199254740993' },
    ]);
    expect((await reports.getAgingReport(businessId)).summary.days1_30).toBe('18014398509481988');
  });

  it('keeps foreign currency, noncash credits and unsupported paid flags out of rupiah receipts', async () => {
    const invoice = await createInvoice('LOCAL', 'partial', 1_000_000, 10, 400_000);
    const usd = await createInvoice('DOLLARS', 'partial', 9_900, 12);
    await db.invoice.update({ where: { id: usd.id }, data: {
      currencyCode: 'USD', currencyMinorUnit: 2,
      payments: { create: { currencyCode: 'USD', date: new Date(), amount: 2_500, method: 'transfer' } },
    } });
    const legacy = await createInvoice('LEGACY', 'paid', 150_000, 12);
    await db.creditNote.create({ data: {
      invoiceId: invoice.id, businessId, customerId, status: 'applied', appliedAmount: 200_000,
      total: 200_000, issueDate: new Date(), creditNoteNumber: 'CREDIT',
    } });
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({ currencyCode: 'IDR', currencyMinorUnit: 0, totalOutstanding: 400_000,
      reconciliation: [{ id: legacy.id, remaining: 150_000 }] });
    expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 400_000, outstanding: 400_000 });
    const recent = await reports.getRecentInvoices(businessId);
    expect(recent.map(row => row.id).sort()).toEqual([invoice.id, legacy.id].sort());
    expect(recent.find(row => row.id === invoice.id)).toMatchObject({ total: 1_000_000, remaining: 400_000 });
    expect(recent.find(row => row.id === legacy.id)).toMatchObject({ status: 'paid', remaining: 150_000 });
    expect(await reports.getRecentInvoices(businessId, 1, 'USD')).toMatchObject([
      { id: usd.id, total: 9_900, remaining: 7_400, currencyCode: 'USD', currencyMinorUnit: 2 },
    ]);
    expect((await reports.getCashFlowStatement(businessId)).netCashFlow).toBe(400_000);
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 400_000, receivables: 400_000 });
    expect(await receivables.getSummary(businessId, 'USD')).toMatchObject({
      currencyCode: 'USD', currencyMinorUnit: 2, availableCurrencies: ['IDR', 'USD'],
      totalOutstanding: 7_400, reconciliation: [],
    });
    const dollarGroups = (await receivables.getAging(businessId, 'USD', true)).groups!;
    expect(dollarGroups.flatMap(group => group.invoices.map(row => row.id))).toEqual([usd.id]);
    expect(dollarGroups[2]).toMatchObject({ count: 1, totalAmount: 7400 });
    expect(dollarGroups.filter(group => group !== dollarGroups[2]).every(group => group.count === 0 && group.totalAmount === 0)).toBe(true);
    expect((await reports.getDashboard(businessId, 'USD')).revenue).toMatchObject({ total: 2_500, outstanding: 7_400 });
    expect(await reports.getGeneralLedger(businessId)).toMatchObject({ undatedCredits: { count: 1, total: 200_000 } });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      currencyMinorUnit: 2, assets: { cash: 2_500, receivables: 7_400 },
    });
    await expect(receivables.getSummary(businessId, 'ZZZ')).rejects.toThrow('Mata uang');
  });

  it('posts installments and rounded tax in their receipt periods, including the last calendar day', async () => {
    const invoice = await createInvoice('CROSS-PERIOD', 'paid', 1_000_000, 0);
    const january = { from: '2025-01-01', to: '2025-01-31' };
    const february = { from: '2025-02-01', to: '2025-02-28' };
    const first = new Date('2025-01-31T16:59:59.999Z'), second = new Date('2025-01-31T17:00:00Z');
    await db.invoice.update({ where: { id: invoice.id }, data: {
      issueDate: new Date('2025-01-01'), taxAmount: 100_003,
      payments: { create: [
        { currencyCode: 'IDR', date: first, amount: 400_000, method: 'transfer' },
        { currencyCode: 'IDR', date: second, amount: 610_000, method: 'transfer' },
      ] },
    } });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({
      revenue: 359_999, taxCollected: 40_001, invoiceCount: 1,
    });
    expect(await reports.getProfitLoss(businessId, february)).toMatchObject({
      revenue: 539_998, taxCollected: 60_002, invoiceCount: 1,
    });
    expect(await reports.getCashFlowStatement(businessId, january)).toMatchObject({ netCashFlow: 400_000 });
    expect(await reports.getCashFlowStatement(businessId, february)).toMatchObject({ netCashFlow: 610_000 });
    expect(await reports.getRevenueReport(businessId, { startDate: january.from, endDate: january.to })).toMatchObject({
      summary: { total: 400_000, count: 1 }, invoices: [{ id: invoice.id, invoiceTotal: 1_000_000, total: 400_000, paidAt: first }],
    });
    expect((await reports.getGeneralLedger(businessId, january)).entries).toEqual([
      expect.objectContaining({ type: 'PAYMENT', credit: 400_000 }), expect.objectContaining({ type: 'INVOICE', debit: 1_000_000 }),
    ]);
  });

  const lastJan = new Date('2025-01-31T16:59:59.999Z');
  const firstFeb = new Date('2025-01-31T17:00:00Z');
  const firstMar = new Date('2025-02-28T17:00:00Z');
  async function priceCredit(amount: number, paid: number, delivery: Date, appliedAt: Date | null) {
    const invoice = await createInvoice('PRICE', 'paid', 100000, 0);
    const product = await db.product.create({ data: { businessId, name: 'Barang', unitCost: 30000, unitCostCurrencyCode: 'IDR' } });
    const row = await db.invoice.update({ where: { id: invoice.id }, data: {
      subtotal: 100000, issueDate: lastJan,
      items: { create: { productId: product.id, qty: 2, description: product.name, unitPrice: 50000, total: 100000 } },
      payments: paid ? { create: { currencyCode: 'IDR', amount: paid, date: lastJan, method: 'cash' } } : undefined,
    }, include: { items: true } });
    await captureIssuedCosts(db, row.id, businessId, 'draft');
    await db.deliveryNote.create({ data: { businessId, invoiceId: row.id, noteNumber: 'PRICE-D', deliveryDate: delivery,
      confirmedAt: delivery, recipient: 'Pelanggan', items: { create: { invoiceItemId: row.items[0].id,
        description: product.name, qty: 2 } } } });
    return db.creditNote.create({ data: { invoiceId: row.id, customerId, businessId, creditNoteNumber: 'PRICE-CN',
      status: 'applied', currencyCode: 'IDR', issueDate: appliedAt ?? firstFeb, appliedAt, appliedAmount: amount, total: amount } });
  }
  it.each([firstFeb, null])('releases the remaining cost when a manual credit settles the price (%s)', async appliedAt => {
    const note = await priceCredit(20000, 80000, lastJan, appliedAt);
    expect(await reports.getProfitLoss(businessId, { to: '2025-01-31' })).toMatchObject({ costOfGoodsSold: 48000 });
    expect(await reports.getProfitLoss(businessId, { from: '2025-02-01' })).toMatchObject({
      revenue: 0, costOfGoodsSold: 12000, grossProfit: -12000 });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 80000, costOfGoodsSold: 60000, grossProfit: 20000 });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: 80000 });
    await db.creditNote.update({ where: { id: note.id }, data: { status: 'cancelled', cancelledAt: firstMar } });
    expect(await reports.getProfitLoss(businessId, { to: '2025-02-28' })).toMatchObject({ grossProfit: 20000 });
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01' })).toMatchObject({ costOfGoodsSold: -12000 });
  });

  it.each([[lastJan, firstFeb], [firstFeb, lastJan]])('charges a fully credited delivery only after both events (%s, %s)', async (delivery, appliedAt) => {
    const note = await priceCredit(100000, 0, delivery, appliedAt);
    expect(await reports.getProfitLoss(businessId, { to: '2025-01-31' })).toMatchObject({ costOfGoodsSold: 0 });
    expect(await reports.getProfitLoss(businessId, { from: '2025-02-01' })).toMatchObject({
      revenue: 0, costOfGoodsSold: 60000, freeGoodsCost: 60000, netProfit: -60000 });
    await db.creditNote.update({ where: { id: note.id }, data: { status: 'cancelled', cancelledAt: firstMar } });
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01' })).toMatchObject({ costOfGoodsSold: -60000 });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ costOfGoodsSold: 0 });
  });

  it('allocates frozen weighted and fractional costs with cash receipts across WIB cutoffs', async () => {
    const invoice = await createInvoice('CASH-COST', 'paid', 330, 0);
    const first = new Date('2025-01-31T16:59:59.999Z');
    const second = new Date('2025-01-31T17:00:00Z');
    const product = await db.product.create({ data: {
      businessId, name: 'Barang', trackStock: true, currentStock: 3, unitCost: 33, unitCostCurrencyCode: 'IDR', stockValue: '100',
    } });
    const service = await db.product.create({ data: {
      businessId, name: 'Jasa', unitCost: 5, unitCostCurrencyCode: 'IDR',
    } });
    await db.invoice.update({ where: { id: invoice.id }, data: {
      subtotal: 350, discountAmount: 50, taxAmount: 30,
      items: { create: [
        { productId: product.id, qty: 3, description: product.name, unitPrice: 100, total: 300 },
        { productId: service.id, qty: 1.5, description: service.name, unitPrice: 33, total: 50 },
      ] },
      payments: { create: [
        { currencyCode: 'IDR', date: first, amount: 100, method: 'cash' },
        { currencyCode: 'IDR', date: second, amount: 230, method: 'transfer' },
        { currencyCode: 'IDR', date: new Date('2025-03-01'), amount: 20, method: 'transfer' },
      ] },
    } });
    await captureIssuedCosts(db, invoice.id, businessId, 'draft');
    await db.product.updateMany({ where: { businessId }, data: { unitCost: 900, stockValue: null } });
    await db.expense.create({ data: { businessId, date: second, categoryType: 'operational', amount: 20, description: 'Kurir' } });
    expect(await reports.getProfitLoss(businessId, { to: '2025-01-31' })).toMatchObject({
      revenue: 91, taxCollected: 9, costOfGoodsSold: 32, grossProfit: 59, netProfit: 59, grossMarginPercent: 64.84,
    });
    expect(await reports.getProfitLoss(businessId, { from: '2025-02-01', to: '2025-02-28' })).toMatchObject({
      revenue: 209, taxCollected: 21, costOfGoodsSold: 76, grossProfit: 133, totalExpenses: 20, netProfit: 113,
    });
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01' })).toMatchObject({
      revenue: 0, taxCollected: 0, costOfGoodsSold: 0, grossMarginPercent: null, netMarginPercent: null,
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      revenue: 300, taxCollected: 30, costOfGoodsSold: 108, grossProfit: 192, totalExpenses: 20, netProfit: 172,
      grossMarginPercent: 64, netMarginPercent: 57.33, missingCostCount: 0, missingInvoiceCount: 0,
    });
  });

  async function deliverAfterPurchase(qty: number) {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const product = await db.product.create({ data: {
      businessId, name: 'Barang', price: 100_000, trackStock: true, currentStock: 1,
      unitCost: 60_000, unitCostCurrencyCode: 'IDR', stockValue: '60000',
    } });
    const total = qty * 100_000;
    const { id } = await createInvoice('HPP', 'paid', total, 0);
    const invoice = await db.invoice.update({ where: { id }, data: {
      subtotal: total, issueDate: lastJan,
      items: { create: { productId: product.id, qty, description: product.name, unitPrice: 100_000, total } },
      payments: { create: { currencyCode: 'IDR', date: lastJan, amount: total, method: 'cash' } },
    }, include: { items: true } });
    const invoiceItemId = invoice.items[0].id;
    await captureIssuedCosts(db, id, businessId, 'draft');
    await moveStock(db, { businessId, productId: product.id, kind: 'purchase', delta: 1,
      price: 100_000n, currencyCode: 'IDR', createdAt: lastJan });
    const deliveries = new DeliveryNotesService(db, new AuditService(db));
    const note = await deliveries.create(businessId, {
      invoiceId: id, recipient: 'Pelanggan', deliveryDate: '2025-01-31',
      items: [{ invoiceItemId, description: product.name, qty: 1 }],
    });
    const margin = () => readInvoiceMargin(db, id, businessId, userId);
    expect(await margin()).toMatchObject({ totalCost: qty * 60_000 });
    await deliveries.confirm(businessId, note.id, userId, {});
    await deliveries.confirm(businessId, note.id, userId, {});
    await db.deliveryNote.update({ where: { id: note.id }, data: { confirmedAt: firstFeb } });
    const movement = await db.stockMovement.update({
      where: { businessId_kind_sourceId: { businessId, kind: 'delivery', sourceId: note.items[0].id } },
      data: { createdAt: firstFeb },
    });
    expect(movement).toMatchObject({ delta: -1, previousValue: '160000', stockValue: '80000' });
    return { id, invoiceItemId, productId: product.id, userId, deliveries, note, margin };
  }

  it('recognizes only the actual delivery cost difference in the confirmation month and preserves the issued snapshot', async () => {
    const { invoiceItemId, productId, margin } = await deliverAfterPurchase(1);
    await moveStock(db, { businessId, productId, kind: 'purchase', delta: 1,
      price: 120_000n, currencyCode: 'IDR', createdAt: firstMar });
    expect(await db.invoiceItemCost.findUniqueOrThrow({ where: { itemId: invoiceItemId } }))
      .toMatchObject({ unitCost: 60_000n, lineCost: '60000' });
    expect(await reports.getProfitLoss(businessId, { to: '2025-01-31' })).toMatchObject({
      revenue: 100_000, costOfGoodsSold: 60_000, grossProfit: 40_000,
    });
    expect(await reports.getProfitLoss(businessId, { from: '2025-02-01', to: '2025-02-28' })).toMatchObject({
      revenue: 0, costOfGoodsSold: 20_000, grossProfit: -20_000,
    });
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01' })).toMatchObject({ costOfGoodsSold: 0 });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      revenue: 100_000, costOfGoodsSold: 80_000, grossProfit: 20_000, totalExpenses: 0, missingCostCount: 0,
    });
    expect(await margin()).toMatchObject({ status: 'complete', totalCost: 80_000, grossProfit: 20_000, marginPercent: 20 });
  });

  it('retains issued costs when the historical document and stock ledger use different minor units', async () => {
    const { id, margin } = await deliverAfterPurchase(1);
    await db.invoice.update({ where: { id }, data: { currencyMinorUnit: 2 } });
    expect(await margin()).toMatchObject({ totalCost: 60_000, deliveryCost: { unverifiedCount: 1 } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ costOfGoodsSold: 60_000 });
  });

  it('retains the issued cost of undelivered units and reverses only the delivery difference on correction', async () => {
    const { userId, deliveries, note, margin } = await deliverAfterPurchase(2);
    expect(await margin()).toMatchObject({ totalCost: 140_000, grossProfit: 60_000 });
    const requestId = crypto.randomUUID();
    await deliveries.correctItem(businessId, note.id, note.items[0].id, userId, {
      requestId, expectedQty: 1, actualQty: 0, reason: 'Batal kirim',
    });
    await db.deliveryCorrection.update({ where: { id: requestId }, data: { createdAt: firstMar } });
    await db.stockMovement.updateMany({ where: { businessId, kind: 'delivery_correction', sourceId: requestId },
      data: { createdAt: firstMar } });
    expect(await reports.getProfitLoss(businessId, { to: '2025-02-28' })).toMatchObject({ costOfGoodsSold: 140_000 });
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01', to: '2025-03-31' })).toMatchObject({
      revenue: 0, costOfGoodsSold: -20_000, grossProfit: 20_000,
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ costOfGoodsSold: 120_000 });
    expect(await margin()).toMatchObject({ totalCost: 120_000, grossProfit: 80_000 });
  });

  it.each([true, false])('reverses the actual cost only for goods returned to stock (restock=%s)', async restock => {
    const { id, userId, invoiceItemId, productId, margin } = await deliverAfterPurchase(2);
    const returns = new SalesReturnsService(db, new AuditService(db));
    const { version } = await returns.list(businessId, id, userId);
    const saleReturn = await returns.create(businessId, id, userId, {
      expectedVersion: version, items: [{ invoiceItemId, qty: 1, restock }],
      requestId: crypto.randomUUID(), reason: 'Retur', confirmedRefundAmount: 100_000, refundMethod: 'cash',
    });
    await db.salesReturn.update({ where: { id: saleReturn.id }, data: { createdAt: firstMar } });
    const restored = await db.stockMovement.updateMany({ where: { businessId, productId, kind: 'return' },
      data: { createdAt: firstMar } });
    expect(restored.count).toBe(restock ? 1 : 0);
    expect(await reports.getProfitLoss(businessId, { from: '2025-03-01', to: '2025-03-31' })).toMatchObject({
      revenue: -100_000, costOfGoodsSold: restock ? -80_000 : 0,
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ costOfGoodsSold: restock ? 60_000 : 140_000 });
    expect(await margin()).toMatchObject({ netSales: 100_000, totalCost: restock ? 60_000 : 140_000 });
  });

  async function returnedSale(paid: number, qty: number, shipped: boolean, restock: boolean) {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const first = new Date('2025-01-31T16:59:59.999Z');
    const second = new Date('2025-01-31T17:00:00Z');
    const product = await db.product.create({ data: {
      businessId, name: 'Barang', price: 100, trackStock: true, currentStock: 10,
      unitCost: 60, unitCostCurrencyCode: 'IDR', stockValue: '600',
    } });
    const { id } = await createInvoice('RET', paid === 1100 ? 'paid' : paid ? 'partial' : 'sent', 1100, 0);
    const invoice = await db.invoice.update({ where: { id }, data: {
      subtotal: 1000, taxAmount: 100, issueDate: first,
      items: { create: { productId: product.id, qty: 10, description: product.name, unitPrice: 100, total: 1000 } },
      payments: paid ? { create: { currencyCode: 'IDR', date: first, amount: paid, method: 'cash' } } : undefined,
    }, include: { items: true } });
    await captureIssuedCosts(db, id, businessId, 'draft');
    const invoiceItemId = invoice.items[0].id;
    const audit = new AuditService(db);
    if (shipped) {
      const service = new DeliveryNotesService(db, audit);
      const note = await service.create(businessId, {
        invoiceId: id, recipient: 'Pelanggan', deliveryDate: '2025-01-31',
        items: [{ invoiceItemId, description: product.name, qty: 10 }],
      });
      await service.confirm(businessId, note.id, userId, {});
    }
    const service = new SalesReturnsService(db, audit);
    const { version } = await service.list(businessId, id, userId);
    const refund = Math.max(0, qty * 110 - (1100 - paid));
    const request = {
      expectedVersion: version, items: [{ invoiceItemId, qty, restock }],
      requestId: crypto.randomUUID(), reason: 'Retur', confirmedRefundAmount: refund, refundMethod: refund ? 'transfer' : undefined,
    };
    await service.create(businessId, id, userId, request);
    await service.create(businessId, id, userId, request);
    await db.salesReturn.updateMany({ where: { invoiceId: id }, data: { createdAt: second } });
    await db.creditNote.updateMany({ where: { invoiceId: id }, data: { issueDate: second, appliedAt: second } });
    return readInvoiceMargin(db, id, businessId, userId);
  }

  it('posts a mixed credit and refund once in the return month without rewriting the previous WIB period', async () => {
    expect(await returnedSale(880, 5, true, true)).toMatchObject({
      returnCount: 1, netSales: 500, totalCost: 300, grossProfit: 200, marginPercent: 40,
    });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    // The invoice export is a current snapshot, even when filtered by its original issue date.
    const { csv } = await reports.exportInvoicesCSV(businessId, { endDate: '2025-01-31' });
    expect(csv.split('\n')[0]).toMatch(/Paid,Applied Credit,Remaining,Refunded,Net Paid,Book Remaining,Collectible,Pending Posting$/);
    expect(csv).toMatch(/"880","220","0","330","550","0","0","no"$/);
    expect(await reports.getProfitLoss(businessId, { to: '2025-01-31' })).toMatchObject({
      returns: 0, customerRefunds: 0, revenue: 800, taxCollected: 80, costOfGoodsSold: 480, grossProfit: 320,
    });
    expect(await reports.getProfitLoss(businessId, feb)).toMatchObject({
      returns: 550, customerRefunds: 330, revenue: -300, taxCollected: -30, costOfGoodsSold: -180, grossProfit: -120,
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      revenue: 500, taxCollected: 50, costOfGoodsSold: 300, grossProfit: 200, netProfit: 200, missingInvoiceCount: 0,
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 550, receivables: 0, inventory: 300 }, tax: { collected: 50 }, customerRefunds: 330,
    });
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: -330, operatingActivities: { outflows: { customerRefunds: 330, transactionCount: 1 } },
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: 550, monthlyBreakdown: [{ month: '2025-01', inflow: 880 }, { month: '2025-02', outflow: 330 }],
    });
    expect(await reports.getRevenueReport(businessId, { startDate: feb.from, endDate: feb.to })).toMatchObject({
      summary: { count: 1, total: -330 }, invoices: [{ total: -330, customerRefunds: 330 }],
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(new Date('2025-02-10').getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 550, thisMonth: -330, outstanding: 0 });
      expect((await reports.getChartData(businessId, 2)).monthlyRevenue).toMatchObject([{ revenue: 880 }, { revenue: -330 }]);
    } finally { now.mockRestore(); }
    expect((await reports.getGeneralLedger(businessId, feb)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'CREDIT_NOTE', credit: 220 }),
      expect.objectContaining({ type: 'SALES_RETURN', credit: 330 }),
      expect.objectContaining({ type: 'CUSTOMER_REFUND', debit: 330 }),
    ]));
    expect((await reports.getGeneralLedger(businessId)).summary).toMatchObject({
      totalDebit: 1430, totalCredit: 1430, balance: 0, transactionCount: 5,
    });
    expect(await reports.getProfitLoss(businessId, { currencyCode: 'USD' })).toMatchObject({ customerRefunds: 0, returns: 0 });
  });

  it.each([
    { shipped: true, paid: 1100, loss: 600 },
    { shipped: true, paid: 0, loss: 600 },
    { shipped: false, paid: 0, loss: 0 },
  ])('recognizes damaged goods losses only for shipped items (shipped=$shipped, paid=$paid)', async ({ shipped, paid, loss }) => {
    expect(await returnedSale(paid, 10, shipped, false)).toMatchObject({
      netSales: 0, totalCost: loss, grossProfit: -loss || 0, marginPercent: null,
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      returns: 1100, customerRefunds: paid, revenue: 0, taxCollected: 0, costOfGoodsSold: loss, netProfit: -loss || 0,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: 0 });
  });

  it('restores the receivable and offsets only the refunded part when a mixed sales return is cancelled', async () => {
    await returnedSale(880, 5, true, true);
    const returns = new SalesReturnsService(db, new AuditService(db));
    const original = await db.salesReturn.findFirstOrThrow({ where: { businessId } });
    const { invoiceId, actorId } = original;
    const { version } = await returns.list(businessId, invoiceId, actorId);
    await returns.revise(businessId, invoiceId, original.id, actorId, {
      expectedVersion: version, items: [], requestId: crypto.randomUUID(), reason: 'Batal', confirmedRefundDelta: -330,
    });
    const cancelledAt = new Date('2025-02-28T17:00:00Z');
    await db.salesReturn.update({ where: { id: original.id }, data: { reversedAt: cancelledAt } });
    await db.creditNote.update({ where: { id: original.creditNoteId! }, data: { cancelledAt } });
    const march = { from: '2025-03-01', to: '2025-03-31' };
    expect((await reports.exportInvoicesCSV(businessId)).csv).toMatch(/"880","0","220","0","880","220","220","no"$/);
    expect(await reports.getProfitLoss(businessId, march)).toMatchObject({
      revenue: 300, costOfGoodsSold: 180, taxCollected: 30, returns: -550, customerRefunds: -330,
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 880, inventory: 0, receivables: 220 }, tax: { collected: 80, outstanding: 20 },
    });
    const ledger = await reports.getGeneralLedger(businessId, march);
    expect(ledger.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'CREDIT_REVERSAL', debit: 220 }),
      expect.objectContaining({ type: 'SALES_RETURN_REVERSAL', debit: 330 }),
      expect.objectContaining({ type: 'CUSTOMER_REFUND_REVERSAL', credit: 330 }),
    ]));
    expect(ledger.summary).toMatchObject({ balance: -220, transactionCount: 3 });
    expect(await reports.getCashFlowStatement(businessId, march)).toMatchObject({ netCashFlow: 330 });
  });

  it('exports just the replacement refund after correcting a return', async () => {
    await returnedSale(1100, 5, true, true);
    const returns = new SalesReturnsService(db, new AuditService(db));
    const original = await db.salesReturn.findFirstOrThrow({ where: { businessId }, include: { items: true } });
    const { invoiceId, actorId } = original;
    const { version } = await returns.list(businessId, invoiceId, actorId);
    await returns.revise(businessId, invoiceId, original.id, actorId, {
      expectedVersion: version, items: [{ invoiceItemId: original.items[0].invoiceItemId, qty: 2, restock: true }],
      requestId: crypto.randomUUID(), reason: 'Perbaiki jumlah', confirmedRefundDelta: -330,
    });
    expect((await reports.exportInvoicesCSV(businessId)).csv).toMatch(/"1100","0","0","220","880","0","0","no"$/);
  });

  it('sums matching cash returns in the original minor units without rounding large net amounts', async () => {
    const invoice = await createInvoice('PRECISE', 'paid', 1, 0);
    const total = 9007199254741999n;
    await db.invoice.update({ where: { id: invoice.id }, data: {
      currencyCode: 'USD', currencyMinorUnit: 2, subtotal: total, total,
      payments: { create: { date: invoice.issueDate, amount: total, currencyCode: 'USD', method: 'cash' } },
    } });
    const refund = { businessId, invoiceId: invoice.id, currencyCode: 'USD', creditAmount: 0, remainingAfter: 0,
      payloadHash: 'fixture', reason: 'Retur', actorId: 'fixture', refundMethod: 'cash' };
    await db.salesReturn.createMany({ data: [
      { ...refund, refundAmount: 101 }, { ...refund, refundAmount: 201 },
      { ...refund, refundAmount: 501, currencyCode: 'IDR' }, { ...refund, refundAmount: 601, businessId: 'other' },
    ].map((row, index) => ({ ...row, total: row.refundAmount, returnNumber: 'RET-' + index,
      publicId: crypto.randomUUID(), requestId: crypto.randomUUID() })) });
    expect((await reports.exportInvoicesCSV(businessId)).csv)
      .toMatch(/"USD","2","9007199254741999","0","0","302","9007199254741697","0","0","no"$/);
  });

  it('counts unknown lines and legacy invoices separately without losing known or zero costs', async () => {
    const current = await createInvoice('PARTIAL-COST', 'paid', 100, 0, 100);
    for (const [name, unitCost, currency] of [
      ['Known', 250, 'IDR'], ['Free', 0, 'IDR'], ['Unknown', null, null], ['Foreign', 200, 'USD'],
    ] as const) {
      const product = await db.product.create({ data: { businessId, name, unitCost, unitCostCurrencyCode: currency } });
      await db.invoiceItem.create({ data: { invoiceId: current.id, productId: product.id, qty: 1, unitPrice: 25, description: name } });
    }
    await captureIssuedCosts(db, current.id, businessId, 'draft');
    const legacy = await createInvoice('OLD-COST', 'paid', 50, 0, 50);
    await db.invoiceItem.create({ data: { invoiceId: legacy.id, description: 'No snapshot', unitPrice: 50 } });
    await createInvoice('NO-LINES', 'paid', 50, 0, 50);
    await createInvoice('UNPAID', 'sent', 50, 0);
    await createInvoice('DRAFT-CASH', 'draft', 50, 0, 50);
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      invoiceCount: 3, missingCostCount: 3, missingInvoiceCount: 3, revenue: 200, costOfGoodsSold: 250,
      grossProfit: -50, grossMarginPercent: -25, netProfit: -50, netMarginPercent: -25,
    });
  });

  it('keeps minor units exact for large balances and historical currency precision', async () => {
    const date = new Date('2025-01-01');
    const huge = 9007199254740993n;
    const invoice = await createInvoice('LARGE-COST', 'paid', 1, 0);
    await db.invoice.update({ where: { id: invoice.id }, data: {
      total: huge, payments: { create: { date, amount: huge, method: 'cash', currencyCode: 'IDR' } },
    } });
    const item = await db.invoiceItem.create({ data: { invoiceId: invoice.id, description: 'Large', unitPrice: huge } });
    await db.invoiceCostSnapshot.create({ data: { invoiceId: invoice.id, items: { create: {
      itemId: item.id, unitCost: huge, currencyCode: 'IDR',
    } } } });
    await db.expense.create({ data: { businessId, description: 'Beban', amount: huge, date, categoryType: 'other' } });
    for (const [number, precision, amount] of [['USD-OLD', 0, 2], ['USD-CENTS', 2, 51]] as const) {
      await db.invoice.create({ data: {
        businessId, customerId, invoiceNumber: number, publicId: number, currencyCode: 'USD', currencyMinorUnit: precision,
        issueDate: date, dueDate: date, status: 'paid', total: amount,
        payments: { create: { date, amount, method: 'cash', currencyCode: 'USD' } },
      } });
    }
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      revenue: String(huge), costOfGoodsSold: String(huge), grossProfit: 0,
      totalExpenses: String(huge), expenseBreakdown: [{ category: 'other', amount: String(huge) }],
      netProfit: String(-huge), grossMarginPercent: 0, netMarginPercent: -100,
    });
    expect((await reports.getGeneralLedger(businessId)).summary).toMatchObject({
      totalDebit: String(huge * 2n), totalCredit: String(huge), balance: String(-huge),
    });
    expect(await reports.getProfitLoss(businessId, { currencyCode: 'USD' })).toMatchObject({
      currencyMinorUnit: 2, revenue: 251, invoiceCount: 2, missingInvoiceCount: 2, totalExpenses: 0,
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(date.getTime());
    try {
      expect((await reports.getDashboard(businessId, 'USD')).revenue).toMatchObject({ total: 251, thisMonth: 251 });
      expect((await reports.getChartData(businessId, 1, 'USD')).monthlyRevenue).toMatchObject([{ revenue: 251 }]);
    } finally { now.mockRestore(); }
    expect(await reports.getRevenueReport(businessId, { currencyCode: 'USD' })).toMatchObject({
      summary: { total: 251 }, invoices: expect.arrayContaining([expect.objectContaining({
        invoiceNumber: 'USD-OLD', total: 200, invoiceTotal: 200,
      })]),
    });
    expect((await reports.getBalanceSheet(businessId, 'USD')).assets.cash).toBe(251);
    expect((await reports.getCashFlowStatement(businessId, { currencyCode: 'USD' })).netCashFlow).toBe(251);
    expect((await reports.getGeneralLedger(businessId, { currencyCode: 'USD' })).summary).toMatchObject({
      totalDebit: 251, totalCredit: 251, balance: 0,
    });
    expect(await reports.getRecentInvoices(businessId, 5, 'USD')).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoiceNumber: 'USD-OLD', total: 200, currencyMinorUnit: 2 }),
    ]));
    expect((await reports.exportInvoicesCSV(businessId)).csv).toContain(`"${huge}","IDR","0","${huge}"`);
  });

  it('exports saved discounts, taxable base, tax and actual balances without spreadsheet formulas', async () => {
    const customer = await db.customer.create({ data: { businessId, name: '  =Toko, "Uji"' } });
    const invoice = await createInvoice('+INV-DISC', 'partial', 99900, 2, 40000, { businessId, customerId: customer.id });
    await db.invoice.update({ where: { id: invoice.id }, data: { subtotal: 100000, discountAmount: 10000, taxAmount: 9900 } });
    await db.creditNote.create({ data: {
      businessId, customerId: customer.id, invoiceId: invoice.id, creditNoteNumber: 'DISC-CREDIT', currencyCode: 'IDR',
      issueDate: invoice.issueDate, status: 'applied', total: 5000, appliedAt: invoice.issueDate, appliedAmount: 5000,
    } });
    const gift = await createInvoice('GIFT', 'paid', 0, 3);
    await db.invoice.update({ where: { id: gift.id }, data: { subtotal: 100000, discountAmount: 100000 } });
    await createInvoice('TODAY', 'sent', 200, 0);
    const fx = await createInvoice('FOREIGN', 'sent', 123, 1);
    const huge = 9007199254741002n;
    await db.invoice.update({ where: { id: fx.id }, data: {
      subtotal: huge, discountAmount: 10, taxAmount: 1, total: huge - 9n, currencyCode: 'USD', currencyMinorUnit: 2,
    } });
    const result = await reports.exportInvoicesCSV(businessId);
    expect(result.csv).toContain('Subtotal,Discount,Subtotal After Discount,Tax,Total,Currency,Minor Unit');
    expect(result.csv).toContain(`"'+INV-DISC","'  =Toko, ""Uji"""`);
    expect(result.csv).toContain('"100000","10000","90000","9900","99900","IDR","0","40000","5000","54900","0","40000","54900","54900","no"');
    expect(result.csv).toContain('"100000","100000","0","0","0","IDR","0","0","0","0"');
    expect(result.csv).toContain(`"${huge}","10","${huge - 10n}","1","${huge - 9n}","USD","2","0","0","${huge - 9n}","0","0","${huge - 9n}","${huge - 9n}","no"`);
    expect((await reports.exportInvoicesCSV(businessId, { currencyCode: 'IDR', status: 'overdue' })).count).toBe(1);
    expect((await reports.exportInvoicesCSV(businessId, { currencyCode: 'IDR', status: 'open' })).count).toBe(2);
    expect((await reports.exportInvoicesCSV(businessId, { status: 'open', search: '  tOkO ' })).count).toBe(1);
    expect((await reports.exportInvoicesCSV(businessId, { status: 'paid', search: 'disc' })).count).toBe(0);
    await expect(reports.exportInvoicesCSV(businessId, { status: 'unknown' })).rejects.toThrow('Status');
  });

  it('normalizes open USD balances once and keeps the original precision for invoice previews', async () => {
    const old = await createInvoice('OPEN-OLD', 'partial', 10, 4);
    const cents = await createInvoice('OPEN-CENTS', 'sent', 51, 4);
    const other = await db.customer.create({ data: { businessId, name: 'Other' } });
    const competitor = await createInvoice('OPEN-OTHER', 'sent', 620, 4, undefined, { businessId, customerId: other.id });
    await db.invoice.updateMany({ where: { id: { in: [cents.id, competitor.id] } }, data: { currencyCode: 'USD', currencyMinorUnit: 2 } });
    await db.invoice.update({ where: { id: old.id }, data: {
      currencyCode: 'USD', currencyMinorUnit: 0,
      payments: { create: { date: old.issueDate, amount: 3, method: 'cash', currencyCode: 'USD' } },
    } });
    await db.creditNote.create({ data: {
      businessId, customerId, invoiceId: old.id, creditNoteNumber: 'USD-CREDIT', currencyCode: 'USD',
      issueDate: old.issueDate, status: 'applied', total: 1, appliedAt: old.issueDate, appliedAmount: 1,
    } });
    expect(await receivables.getSummary(businessId, 'USD')).toMatchObject({
      currencyMinorUnit: 2, totalOutstanding: 1271, totalOverdue: 1271, invoiceCount: 3,
      topDebtors: [{ customerId, remainingAmount: 651 }, { customerId: other.id, remainingAmount: 620 }],
    });
    const groups = (await receivables.getAging(businessId, 'USD', true)).groups!;
    expect(groups[1]).toMatchObject({ count: 3, totalAmount: 1271 });
    expect(groups[1].invoices.find(row => row.id === old.id)).toMatchObject({ remaining: 600, invoiceCurrencyMinorUnit: 0 });
    expect(groups[1].invoices.find(row => row.id === cents.id)).not.toHaveProperty('invoiceCurrencyMinorUnit');
    const aging = await reports.getAgingReport(businessId, 'USD');
    expect(aging.summary.days1_30).toBe(1271);
    expect(aging.aging.days1_30.find(row => row.id === old.id)).toMatchObject({ total: 1000, remaining: 600 });
    expect(await reports.getRecentInvoices(businessId, 5, 'USD')).toContainEqual(expect.objectContaining({
      id: old.id, total: 1000, remaining: 600, currencyMinorUnit: 2,
    }));
    expect((await reports.getDashboard(businessId, 'USD')).revenue).toMatchObject({ total: 300, outstanding: 1271 });
    expect((await reports.getChartData(businessId, 1, 'USD')).topDebtors).toMatchObject([
      { id: customerId, total: 651 }, { id: other.id, total: 620 },
    ]);
    expect((await reports.getGeneralLedger(businessId, { currencyCode: 'USD' })).summary).toMatchObject({
      totalDebit: 1671, totalCredit: 400, balance: -1271,
    });
    expect((await reports.getBalanceSheet(businessId, 'USD')).assets).toMatchObject({ cash: 300, receivables: 1271 });
    expect((await reports.exportInvoicesCSV(businessId, { currencyCode: 'USD' })).csv).toContain('"10","USD","0","3","1","6"');
  });

  it('keeps report precision stable across periods for customer and supplier claims, stock and catalog expenses', async () => {
    await returnedSale(880, 5, true, true);
    const { settle } = await supplierReturn('refund');
    const date = new Date('2025-03-02');
    await db.invoice.create({ data: {
      businessId, customerId, invoiceNumber: 'PRECISE', publicId: 'PRECISE', issueDate: date, dueDate: date,
      currencyCode: 'IDR', currencyMinorUnit: 2, total: 51, status: 'paid',
      payments: { create: { amount: 51, currencyCode: 'IDR', date, method: 'cash' } },
    } });
    await db.expense.create({ data: { businessId, description: 'Expense', categoryType: 'other', amount: 1, date } });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      currencyMinorUnit: 2, assets: { cash: 14951, inventory: 60000, supplierRefundsDue: 10000 },
      customerRefunds: 33000, supplierPayments: 40000, liabilities: { taxCollected: 5000, expenses: 100 },
    });
    await settle();
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      currencyMinorUnit: 2, assets: { cash: 24951, inventory: 60000, supplierRefundsDue: 0, total: 84951 },
      supplierRefunds: 10000, supplierPayments: 30000, equity: 79951,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      currencyMinorUnit: 2, netCashFlow: 24951, operatingActivities: {
        inflows: { total: 98051, supplierRefunds: 10000 },
        outflows: { total: 73100, supplierPayments: 40000, customerRefunds: 33000 },
      },
    });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      currencyMinorUnit: 2, revenue: 50051, taxCollected: 5000, costOfGoodsSold: 30000, totalExpenses: 100, netProfit: 19951,
    });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    expect(await reports.getProfitLoss(businessId, feb)).toMatchObject({
      currencyMinorUnit: 2, revenue: -30000, taxCollected: -3000, costOfGoodsSold: -18000, returns: 55000, customerRefunds: 33000,
    });
    expect(await reports.getRevenueReport(businessId, { startDate: feb.from, endDate: feb.to })).toMatchObject({
      currencyMinorUnit: 2, summary: { total: -33000 }, invoices: [{ customerRefunds: 33000, invoiceTotal: 110000 }],
    });
    expect((await reports.getGeneralLedger(businessId)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'CUSTOMER_REFUND', debit: 33000 }),
      expect.objectContaining({ type: 'SALES_RETURN', credit: 33000 }),
      expect.objectContaining({ type: 'CREDIT_NOTE', credit: 22000 }),
      expect.objectContaining({ type: 'SUPPLIER_PAYMENT', debit: 40000 }),
      expect.objectContaining({ type: 'SUPPLIER_REFUND', credit: 10000 }),
      expect.objectContaining({ type: 'EXPENSE', debit: 100 }),
    ]));
    const now = jest.spyOn(Date, 'now').mockReturnValue(date.getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 55051, thisMonth: 51 });
      expect((await reports.getChartData(businessId, 3)).monthlyRevenue).toMatchObject([
        { revenue: 88000 }, { revenue: -33000 }, { revenue: 51 },
      ]);
    } finally { now.mockRestore(); }
  });

  it('uses midnight WIB for dashboard, charts, calendar filters and cash movements across New Year', async () => {
    const lastDecember = new Date('2025-12-31T16:59:59.999Z');
    const firstJanuary = new Date('2025-12-31T17:00:00Z');
    const recordedAt = new Date('2025-12-31T22:42:15Z');
    const invoice = await createInvoice('WIB-DEC', 'partial', 1_000_000, 0);
    await db.invoice.update({ where: { id: invoice.id }, data: {
      issueDate: lastDecember,
      payments: { create: [
        { currencyCode: 'IDR', date: lastDecember, amount: 150_000, method: 'transfer' },
        { currencyCode: 'IDR', date: firstJanuary, amount: 400_000, method: 'qris' },
        { currencyCode: 'IDR', date: new Date('2026-01-01'), amount: 100_000, method: 'transfer' },
      ] },
    } });
    const januaryInvoice = await createInvoice('WIB-JAN', 'sent', 100_000, 0);
    await db.invoice.update({ where: { id: januaryInvoice.id }, data: { issueDate: new Date('2026-01-01') } });
    await db.expense.createMany({ data: [
      { businessId, date: lastDecember, amount: 50_000, categoryType: 'other', description: '31 Desember' },
      { businessId, date: recordedAt, amount: 60_000, categoryType: 'other', description: '1 Januari' },
    ] });
    await db.creditNote.create({ data: {
      businessId, customerId, invoiceId: invoice.id, creditNoteNumber: 'WIB-CN', status: 'cancelled',
      issueDate: lastDecember, appliedAmount: 5_000, total: 5_000, appliedAt: lastDecember, cancelledAt: firstJanuary,
    } });
    const now = jest.spyOn(Date, 'now').mockReturnValue(recordedAt.getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 650_000, thisMonth: 500_000 });
      expect((await reports.getChartData(businessId, 2)).monthlyRevenue).toEqual([
        { month: 'Des 2025', revenue: 150_000, invoiceCount: 1, paidCount: 0 },
        { month: 'Jan 2026', revenue: 500_000, invoiceCount: 1, paidCount: 0 },
      ]);
    } finally { now.mockRestore(); }

    const januaryDay = { from: '2026-01-01', to: '2026-01-01' };
    expect((await reports.getProfitLoss(businessId, januaryDay))).toMatchObject({ revenue: 500_000, totalExpenses: 60_000 });
    const ledger = await reports.getGeneralLedger(businessId, januaryDay);
    expect(ledger.entries.map(row => row.type).sort()).toEqual(['CREDIT_REVERSAL', 'EXPENSE', 'INVOICE', 'PAYMENT', 'PAYMENT']);
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: 540_000, monthlyBreakdown: [
        { month: '2025-12', inflow: 150_000, outflow: 50_000 },
        { month: '2026-01', inflow: 500_000, outflow: 60_000 },
      ],
    });
    expect((await reports.exportInvoicesCSV(businessId, { startDate: januaryDay.from, endDate: januaryDay.to })).csv)
      .toContain('"WIB-JAN","Pelanggan","2026-01-01"');
    const receipts = (startDate?: string, endDate?: string) => reports.getRevenueReport(businessId, { startDate, endDate });
    expect((await receipts(firstJanuary.toISOString(), firstJanuary.toISOString())).summary.total).toBe(400_000);
    expect((await receipts(undefined, '2025-12-31')).summary.total).toBe(150_000);
    expect((await receipts('2026-01-01')).summary.total).toBe(500_000);
    await expect(receipts('2026-01-02', '2026-01-01')).rejects.toThrow('Rentang');
  });

  it('includes applied and reversed credits on their recorded dates without moving cash', async () => {
    const invoice = await createInvoice('REVERSAL', 'sent', 500_000, 0);
    await db.creditNote.create({ data: {
      invoiceId: invoice.id, businessId, customerId, status: 'cancelled', appliedAmount: 145_000,
      total: 145_000, issueDate: new Date('2025-04-01'), creditNoteNumber: 'REVERSED-CN',
      appliedAt: new Date('2025-04-26'), cancelledAt: new Date('2025-05-01'),
    } });
    expect((await reports.getGeneralLedger(businessId, { from: '2025-04-01', to: '2025-04-30' })).entries)
      .toEqual([expect.objectContaining({ type: 'CREDIT_NOTE', credit: 145_000 })]);
    expect((await reports.getGeneralLedger(businessId, { from: '2025-05-01', to: '2025-05-31' })).entries)
      .toEqual([expect.objectContaining({ type: 'CREDIT_REVERSAL', debit: 145_000 })]);
    expect((await reports.getCashFlowStatement(businessId)).netCashFlow).toBe(0);
    expect((await receivables.getSummary(businessId)).totalOutstanding).toBe(500_000);
  });

  it('keeps legacy paid invoices in review until the owner reopens them and audits a retry only once', async () => {
    const legacy = await createInvoice('REVIEW', 'paid', 100_000, 30, 40_000);
    const owner = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { userId: true } });
    expect(await receivables.getSummary(businessId)).toMatchObject({
      totalOutstanding: 0, reconciliation: [{ id: legacy.id, totalPaid: 40_000, remaining: 60_000 }],
    });
    await expect(receivables.reopen(businessId, 'different-owner', legacy.id)).rejects.toThrow('tidak ditemukan');
    await expect(receivables.reopen('different-business', owner.userId, legacy.id)).rejects.toThrow('tidak ditemukan');
    await receivables.reopen(businessId, owner.userId, legacy.id);
    await receivables.reopen(businessId, owner.userId, legacy.id);
    expect(await receivables.getSummary(businessId)).toMatchObject({ totalOutstanding: 60_000, reconciliation: [] });
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 40_000, receivables: 60_000 });
    expect(await db.payment.count({ where: { invoiceId: legacy.id } })).toBe(1);
    expect(await db.auditLog.findMany({ where: { resourceId: legacy.id, userId: owner.userId } }))
      .toEqual([expect.objectContaining({ action: 'STATUS_CHANGE' })]);
    const covered = await createInvoice('COVERED-REVIEW', 'paid', 100_000, 0, 100_000);
    await expect(receivables.reopen(businessId, owner.userId, covered.id)).rejects.toThrow('tertutup');
  });

  it('ranks each customer by open balance and scopes report data to the active business', async () => {
    const otherCustomer = await db.customer.create({ data: { businessId, name: 'Pembeli B' } });
    const otherBusiness = await db.business.create({ data: {
      name: 'Usaha Kedua', user: { create: { email: 'other-reports@example.test', passwordHash: 'fixture' } },
    } });
    const outsider = await db.customer.create({ data: { businessId: otherBusiness.id, name: 'Pembeli C' } });
    const oldest = await createInvoice('INSTALLMENT', 'partial', 500_000, 31, 475_000);
    await createInvoice('ADDITIONAL', 'sent', 50_000, 0);
    await createInvoice('UNPAID', 'sent', 100_000, -2, undefined, { businessId, customerId: otherCustomer.id });
    await createInvoice('OTHER', 'partial', 800_000, 1, 100_000, { businessId: otherBusiness.id, customerId: outsider.id });
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({
      totalOutstanding: 175_000, totalOverdue: 25_000, totalCurrent: 150_000, invoiceCount: 3, customerCount: 2,
      topDebtors: [
        { customerId: otherCustomer.id, remainingAmount: 100_000, invoiceCount: 1 },
        { customerId, remainingAmount: 75_000, invoiceCount: 2, oldestDueDate: oldest.dueDate },
      ],
    });
    const detail = (await receivables.getAging(businessId, 'IDR', true)).groups!;
    expect(detail.flatMap(group => group.invoices.map(row => row.invoiceNumber)).sort()).toEqual(['ADDITIONAL', 'INSTALLMENT', 'UNPAID']);
    const recent = await reports.getRecentInvoices(businessId);
    expect(recent.map(row => row.invoiceNumber).sort()).toEqual(['ADDITIONAL', 'INSTALLMENT', 'UNPAID']);
    const balance = await reports.getBalanceSheet(businessId);
    expect(balance.assets).toMatchObject({ cash: 475_000, receivables: 175_000 });
  });
});
