import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { supplierPosition } from './supplier-position';

describe('historical supplier position at the end of a Jakarta business day', () => {
  let dir: string, businessId: string, productId: string;
  let db: PrismaService, service: PurchaseOrdersService;
  const midnight = Date.parse('2025-01-31T17:00:00.000Z');
  const day = 86_400_000;
  const cutoff = (offset: number) => new Date(midnight + offset * day);
  const position = (offset: number, digits = 0) =>
    db.$transaction(tx => supplierPosition(tx, businessId, 'IDR', digits, cutoff(offset)));
  const business = () => db.business.create({ data: {
    name: 'Warung', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } },
  } });

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-supplier-position-'));
    const file = join(dir, 'test.db');
    writeFileSync(file, '', { flag: 'wx' });
    const datasourceUrl = 'file:' + file.replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    service = new PurchaseOrdersService(db);
  }, 30000);

  beforeEach(async () => {
    businessId = (await business()).id;
    productId = (await db.product.create({ data: { businessId, name: 'Buku', trackStock: true, price: 100 } })).id;
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function receive(paymentTerms: 'credit' | 'cash' = 'credit') {
    const order = await service.create(businessId, {
      vendorName: 'Produsen', orderDate: '2025-01-01', paymentTerms,
      items: [{ productId, description: 'Buku', qty: 10, unitPrice: 50 }],
    });
    return service.receiveStock(businessId, order.id);
  }

  it('uses original receipts, installments and only the corrections effective before each cutoff', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const receipt = await receive();
    const order = await service.paySupplier(businessId, receipt.id, {
      requestId: randomUUID(), expectedRemainingAmount: 500, amount: 250,
    });
    now.mockReturnValue(midnight);
    await service.correctReceipt(businessId, order.id, Number(receipt.history[0].items[0].id), {
      expectedQty: 10, actualQty: 8, requestId: randomUUID(), reason: 'Salah hitung',
    });
    const correct = (expectedRevision: number, expectedRemainingAmount: number, actualAmount: number, date: string) =>
      service.correctSupplierPayment(businessId, order.id, order.payments[0].id, {
        requestId: randomUUID(), reason: 'Bank', expectedRevision, expectedRemainingAmount, actualAmount, date,
      });
    await correct(0, 150, 200, '2025-02-01');
    now.mockReturnValue(midnight + day);
    await correct(1, 200, 0, '2025-02-02');
    expect(await position(-1)).toMatchObject({ supplierPayments: 0n, supplierPayables: 0n });
    expect(await position(0)).toMatchObject({ supplierPayments: 250n, supplierPayables: 250n });
    expect(await position(1)).toMatchObject({ supplierPayments: 200n, supplierPayables: 200n });
    expect(await position(2)).toMatchObject({ supplierPayments: 0n, supplierPayables: 400n });
  });

  it('ignores nonbillable deliveries and does not project a later installment into the prior month', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const legacy = await receive();
    await db.purchaseReceipt.updateMany({ where: { purchaseOrderId: legacy.id }, data: { billable: false } });
    await db.purchaseOrder.update({ where: { id: legacy.id }, data: { receivedAmount: 0, hasLegacyReceipts: true } });
    const order = await receive();
    now.mockReturnValue(midnight);
    await service.paySupplier(businessId, order.id, {
      requestId: randomUUID(), expectedRemainingAmount: 500, amount: 300,
    });
    expect(await position(0)).toMatchObject({ supplierPayments: 0n, supplierPayables: 500n });
    expect(await position(1)).toMatchObject({ supplierPayments: 300n, supplierPayables: 200n });
  });

  it('keeps an advance separate from another order’s debt and scopes legacy balances by currency and business', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    await receive();
    now.mockReturnValue(midnight);
    const later = await receive();
    await service.paySupplier(businessId, later.id, {
      requestId: randomUUID(), expectedRemainingAmount: 500, amount: 300, date: '2025-01-31',
    });
    const legacy = { businessId, vendorName: 'Lama', orderNumber: 'Legacy', orderDate: new Date(midnight - 1),
      receivedAmount: 50, paidAmount: 20 };
    await db.purchaseOrder.createMany({ data: [
      legacy, { ...legacy, businessId: (await business()).id },
      { ...legacy, orderNumber: 'Foreign', currencyCode: 'USD' },
    ] });
    expect(await position(0, 2)).toMatchObject({ supplierPayments: 32000n, supplierPayables: 53000n, supplierAdvances: 30000n });
    expect(await position(1)).toMatchObject({ supplierPayments: 320n, supplierPayables: 730n, supplierAdvances: 0n });
  });

  it('keeps the paid and received portions from a partial legacy order when a later delivery is corrected', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight);
    const order = await service.create(businessId, {
      vendorName: 'Pabrik', orderDate: '2025-01-01', paymentTerms: 'cash',
      items: [{ productId, description: 'Buku', qty: 10, unitPrice: 50 }],
    });
    await db.purchaseOrder.update({ where: { id: order.id }, data: { status: 'sent', receivedAmount: 200, paidAmount: 200,
      items: { update: { where: { id: order.items[0].id }, data: { receivedQty: 4 } } } } });
    const received = await service.receiveStock(businessId, order.id, { requestId: randomUUID(), items: [
      { itemId: order.items[0].id, qty: 6, expectedReceivedQty: 4 },
    ] });
    expect(received).toMatchObject({ receivedAmount: 500, paidAmount: 500, legacyPaymentAmount: 200 });
    now.mockReturnValue(midnight + day);
    await service.correctReceipt(businessId, order.id, Number(received.history[0].items[0].id), {
      expectedQty: 6, actualQty: 5, requestId: randomUUID(), reason: 'Salah hitung',
    });
    for (const [offset, paid] of [200n, 500n, 450n].entries()) {
      expect(await position(offset)).toMatchObject({ supplierPayments: paid, supplierPayables: 0n, supplierAdvances: 0n });
    }
  });

  async function claimFor(mode: 'refund' | 'replacement') {
    const receipt = await receive(mode === 'refund' ? 'credit' : 'cash');
    const order = mode === 'refund' ? await service.paySupplier(businessId, receipt.id, {
      requestId: randomUUID(), expectedRemainingAmount: 500, amount: 400,
    }) : receipt;
    const line = order.history[0].items[0];
    const result = await service.returnPurchase(businessId, order.id, Number(line.id), {
      mode, qty: 4, requestId: randomUUID(), reason: 'Rusak', expectedVersion: line.returnVersion,
    });
    return { id: order.id, claim: result.returns[0] };
  }

  // Persist only the report-side effects of a correction. The replacement
  // is an independent claim and can itself be cancelled on a later date.
  async function reviseClaim(returnId: string, actualQty: number, createdAt: Date) {
    const row = await db.purchaseReturn.findUniqueOrThrow({ where: { id: returnId } });
    const { purchaseOrderId, receiptItemId, actorId, actorName, mode } = row;
    const total = row.total * BigInt(actualQty) / BigInt(row.qty);
    const creditAmount = total < row.creditAmount ? total : row.creditAmount;
    const refundAmount = mode === 'refund' ? total - creditAmount : 0n;
    const replacementId = actualQty ? randomUUID() : null;
    const audit = { actorId, actorName, reason: 'Koreksi', payloadHash: 'fixture', createdAt };
    if (replacementId) await db.purchaseReturn.create({ data: {
      ...audit, id: replacementId, purchaseOrderId, receiptItemId, mode, requestId: randomUUID(),
      qty: actualQty, total, creditAmount, refundAmount,
    } });
    await db.purchaseReturn.update({ where: { id: returnId }, data: {
      qty: 0, total: 0, creditAmount: 0, refundAmount: 0, settledAt: createdAt,
      correction: { create: {
        ...audit, requestId: randomUUID(), replacementId, previousQty: row.qty, actualQty,
        previousTotal: row.total, previousCreditAmount: row.creditAmount, previousRefundAmount: row.refundAmount,
      } },
    } });
    await db.purchaseOrder.update({ where: { id: purchaseOrderId }, data: {
      receivedAmount: { increment: row.creditAmount + row.refundAmount - creditAmount - refundAmount },
      paidAmount: { increment: row.refundAmount - refundAmount },
    } });
    return replacementId;
  }

  it('keeps prior credit and cash intact when a settled refund is unwound and the return is later cancelled', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const { id, claim } = await claimFor('refund');
    now.mockReturnValue(midnight + day * 2);
    const paid = await service.settleReturn(businessId, id, claim.id, {
      requestId: randomUUID(), expectedVersion: claim.settlementVersion, date: '2025-02-01', refundMethod: 'cash', amount: 60,
    });
    await service.correctReturnSettlement(businessId, id, claim.id, paid.returns[0].settlements[0].id, {
      requestId: randomUUID(), expectedVersion: paid.returns[0].settlementVersion, date: '2025-02-02', actualAmount: 0, reason: 'Batal',
    });
    await reviseClaim(claim.id, 0, cutoff(2));
    for (const [offset, refunded] of [0n, 60n, 0n, 0n].entries()) {
      expect(await position(offset)).toEqual({
        supplierPayments: 400n - refunded, supplierRefunds: refunded, supplierPayables: offset < 3 ? 0n : 100n,
        supplierRefundsDue: offset < 3 ? 100n - refunded : 0n, supplierAdvances: 0n, supplierReplacementsDue: 0n,
      });
    }
  });

  it.each(['refund', 'replacement'] as const)('counts only the current %s claim across two WIB cutoffs', async mode => {
    jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const { claim } = await claimFor(mode);
    const replacement = await reviseClaim(claim.id, 3, cutoff(0));
    await reviseClaim(replacement!, 0, cutoff(1));
    const refund = mode === 'refund';
    expect(await position(-1)).toMatchObject({ supplierPayments: 0n, supplierPayables: 0n });
    for (const [offset, total] of [200n, 150n, 0n].entries()) {
      expect(await position(offset, 2)).toEqual({
        supplierPayments: refund ? 40000n : 50000n, supplierRefunds: 0n, supplierAdvances: 0n,
        supplierPayables: refund && !total ? 10000n : 0n,
        supplierRefundsDue: refund && total ? (total - 100n) * 100n : 0n,
        supplierReplacementsDue: refund ? 0n : total * 100n,
      });
    }
  });

  it('reduces debt on return and cash only on the effective settlement and correction days', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const { id, claim } = await claimFor('refund');
    now.mockReturnValue(midnight + 2 * day);
    const first = await service.settleReturn(businessId, id, claim.id, {
      requestId: randomUUID(), expectedVersion: claim.settlementVersion, date: '2025-02-01', refundMethod: 'cash', amount: 60,
    });
    const correct = (expectedVersion: string, actualAmount: number, date: string) =>
      service.correctReturnSettlement(businessId, id, claim.id, first.returns[0].settlements[0].id, {
        requestId: randomUUID(), expectedVersion, date, actualAmount, reason: 'Koreksi',
      });
    const next = await correct(first.returns[0].settlementVersion, 20, '2025-02-02');
    await correct(next.returns[0].settlementVersion, 100, '2025-02-03');
    for (const [offset, refunded] of [0n, 60n, 20n, 100n].entries()) {
      expect(await position(offset)).toMatchObject({
        supplierPayments: 400n - refunded, supplierPayables: 0n, supplierRefunds: refunded,
        supplierRefundsDue: 100n - refunded, supplierReplacementsDue: 0n, supplierAdvances: 0n,
      });
    }
  });

  it('preserves original replacement quantities before correction without changing supplier cash', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(midnight - 1);
    const { id, claim } = await claimFor('replacement');
    now.mockReturnValue(midnight + day);
    const first = await service.settleReturn(businessId, id, claim.id, {
      requestId: randomUUID(), expectedVersion: claim.settlementVersion, date: '2025-02-01', qty: 3,
    });
    await service.correctReturnSettlement(businessId, id, claim.id, first.returns[0].settlements[0].id, {
      requestId: randomUUID(), expectedVersion: first.returns[0].settlementVersion, date: '2025-02-02',
      actualQty: 1, reason: 'Selisih', expectedReturnedQty: 0,
    });
    for (const [offset, due] of [200n, 50n, 150n].entries()) {
      expect(await position(offset)).toMatchObject({
        supplierPayments: 500n, supplierPayables: 0n, supplierRefunds: 0n,
        supplierRefundsDue: 0n, supplierReplacementsDue: due, supplierAdvances: 0n,
      });
    }
  });
});
