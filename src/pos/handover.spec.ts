import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { monthlyShifts } from '../reports/monthly-shifts';
import { counterCash } from './drawer-balance';
import { PosService } from './pos.service';

describe('cash posted between drawer counts', () => {
  let db: PrismaService, pos: PosService, directory: string;
  let businessId: string, cashierId: string, drawer: string, invoiceId: string, previousSessionId: string;
  const currency = { currencyCode: 'IDR', currencyMinorUnit: 0 };
  const closedAt = new Date(Date.now() - 3600000);
  const date = jakartaDateRange(jakartaDay(closedAt)).gte;
  const preview = () => pos.handover(businessId, drawer);
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-handover-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    pos = new PosService(db);
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  beforeEach(async () => {
    const business = await db.business.create({ data: {
      name: 'Kedai', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    businessId = business.id;
    cashierId = business.userId;
    drawer = (await db.openingBalance.create({ data: { businessId, accountKey: 'cash', account: 'Cash',
      kind: 'cash', ...currency, amount: 40000, date: new Date('2024-01-01') } })).id;
    previousSessionId = (await db.pOSSession.create({ data: { businessId, cashierId, cashierName: 'A', ...currency,
      drawerAccountId: drawer, closingCash: 10000, closedAt, openedAt: new Date(closedAt.getTime() - 3600000) } })).id;
    const customer = await db.customer.create({ data: { businessId, name: 'Private' } });
    invoiceId = (await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: randomUUID(),
      publicId: randomUUID(), issueDate: date, dueDate: date, ...currency, subtotal: 500, total: 500, status: 'paid' } })).id;
  });

  async function unshiftedDrawer() {
    const { id } = await db.openingBalance.create({ data: { businessId, accountKey: 'spare', account: 'Spare',
      kind: 'cash', ...currency, amount: 100000, date: new Date('2024-01-01') } });
    let time = closedAt.getTime();
    const count = (after: number, action = 'count', priorId?: string) => db.cashCount.create({ data: {
      accountId: id, businessId, requestId: randomUUID(), payloadHash: 'test', ...currency, action, priorId,
      originalBook: 100000, originalExpected: 100000, before: 100000, after, delta: after - 100000,
      physicalDelta: after - 100000, reason: 'Private', actorName: 'Private', createdAt: new Date(time += 1000),
    } });
    const open = (openingCash: number, handoverVersion?: string, openingReason?: string, previousSessionId?: string) =>
      pos.openSession(businessId, { drawerAccountId: id, openingCash, handoverVersion, openingReason, previousSessionId,
        cashierId, cashierName: 'A' });
    return { id, count, open, check: () => pos.handover(businessId, id) };
  }

  it('freezes the latest physical count plus subsequent movements on the first shift and flags its variance at month end', async () => {
    // Keep the original drawer balanced so only the new drawer needs review.
    await db.pOSSession.update({ where: { id: previousSessionId }, data: { openingCash: 10000 } });
    const { id, count, check, open } = await unshiftedDrawer();
    expect(await check()).toBeNull();
    const expense = { businessId, cashAccountId: id, amount: 5000, categoryType: 'operational' as const,
      description: 'Private', date: new Date() };
    await db.expense.create({ data: { ...expense, createdAt: closedAt } });
    const counted = await count(80000);
    const openingCount = { id: counted.id, countedAt: counted.createdAt.toISOString() };
    const first = (await check())!;
    expect(first).toMatchObject({ openingCount, expectedOpeningCash: 80000, handoverEntries: [] });
    await expect(open(80000)).rejects.toThrow('Serah terima berubah');
    await db.expense.create({ data: expense });
    await expect(open(80000, first.handoverVersion)).rejects.toThrow('Serah terima berubah');
    const current = (await check())!;
    expect(current).toMatchObject({ openingCount, expectedOpeningCash: 75000,
      handoverEntries: [{ kind: 'expense', amount: 5000 }] });
    expect(JSON.stringify(current)).not.toContain('Private');
    await expect(open(75000, current.handoverVersion, undefined, counted.id)).rejects.toThrow('Serah terima berubah');
    await expect(open(74000, current.handoverVersion)).rejects.toThrow('Isi alasan selisih');
    const active = await open(74000, current.handoverVersion, 'Koin kurang');
    expect(active).toMatchObject({ openingCount, previousSessionId: null, previousCash: 80000,
      expectedOpeningCash: 75000, openingDifference: -1000, expectedCash: 74000, cashExpense: 0 });
    const closed = await pos.closeSession(businessId, active.id, 74000);
    expect(closed).toMatchObject({ openingCount, difference: 0, needsReview: true });
    const today = jakartaDateKey(new Date());
    const review = async () => (await monthlyShifts(db, businessId, today, today)).shifts;
    expect(await review()).toMatchObject({ unresolvedCount: 1, exceptions: [
      { sessionId: active.id, openingDifference: -1000, openingReason: 'Koin kurang' },
    ] });
    await pos.reviewSession(businessId, active.id, cashierId, {
      expectedVersion: closed.shiftVersion, reason: 'Disetujui', requestId: randomUUID(),
    });
    expect(await review()).toMatchObject({ unresolvedCount: 0 });
    expect(await check()).toMatchObject({ id: active.id, closingCash: 74000 });
    expect(await check()).not.toHaveProperty('openingCount');
  });

  it('invalidates stale first-shift counts after a correction or cancellation and restores a previous zero count', async () => {
    const { count, check, open } = await unshiftedDrawer();
    const older = await count(0);
    const later = await count(80000);
    const first = (await check())!;
    expect(first).toMatchObject({ expectedOpeningCash: 80000 });
    const corrected = await count(81000, 'correct', later.id);
    await expect(open(80000, first.handoverVersion)).rejects.toThrow('Serah terima berubah');
    const second = (await check())!;
    expect(second).toMatchObject({ openingCount: { id: corrected.id }, expectedOpeningCash: 81000 });
    await count(0, 'cancel', corrected.id);
    await expect(open(81000, second.handoverVersion)).rejects.toThrow('Serah terima berubah');
    const restored = (await check())!;
    expect(restored).toMatchObject({ openingCount: { id: older.id }, expectedOpeningCash: 0 });
    expect(await open(0, restored.handoverVersion)).toMatchObject({ previousSessionId: null, previousCash: 0, openingDifference: 0 });
  });

  it('rejects a cancelled first count and never substitutes a book amount for a physical count', async () => {
    const { count, check, open } = await unshiftedDrawer();
    const only = await count(75000);
    const first = (await check())!;
    await count(100000, 'cancel', only.id);
    await expect(open(75000, first.handoverVersion)).rejects.toThrow('Serah terima berubah');
    expect(await check()).toBeNull();
    expect(await open(12000)).toMatchObject({ previousSessionId: null, previousCash: null, openingDifference: null });
  });

  it('includes only attributed cash and active balance refunds inside both windows, then freezes the confirmed opening', async () => {
    const row = { invoiceId, currencyCode: 'IDR', date, cashAccountId: drawer, amount: 9000, method: 'cash' as const };
    await db.payment.createMany({ data: [
      { ...row, cashAccountId: null }, { ...row, createdAt: closedAt },
      { ...row, date: new Date(date.getTime() - 1) }, { ...row, date: new Date('2099-01-01') },
    ] });
    const applied = await db.payment.create({ data: row });
    const use = { businessId, currencyCode: 'IDR', sourceInvoiceId: invoiceId, reason: 'Private', actorName: 'Private',
      date, payloadHash: 'test', requestId: randomUUID(), amount: 100 };
    await db.customerBalanceUse.create({ data: { ...use, kind: 'apply', targetPaymentId: applied.id } });
    expect(await preview()).not.toHaveProperty('handoverVersion');
    const receipt = await db.payment.create({ data: { ...row, amount: 600, note: 'Private' } });
    await db.customerBalanceUse.create({ data: { ...use, kind: 'refund', method: 'cash', requestId: randomUUID(), cashAccountId: drawer } });
    const first = (await preview())!;
    expect(first).toMatchObject({ closingCash: 10000, expectedOpeningCash: 10500, handoverEntries: [
      { kind: 'in', source: 'payment', amount: 600, date: jakartaDateKey(date) },
      { kind: 'out', source: 'balanceRefund', amount: 100 },
    ] });
    expect(JSON.stringify(first)).not.toMatch(/Private|receiptPublicId|invoiceId/);
    const open = (handoverVersion?: string) => pos.openSession(businessId, {
      drawerAccountId: drawer, previousSessionId, openingCash: 10500, cashierId, cashierName: 'A', handoverVersion,
    });
    await db.payment.delete({ where: { id: receipt.id } });
    expect(await preview()).toMatchObject({ expectedOpeningCash: 9900 });
    await db.payment.create({ data: { ...row, amount: 600 } });
    await expect(open(first.handoverVersion)).rejects.toThrow('Serah terima berubah');
    const active = await open((await preview())!.handoverVersion);
    expect(active).toMatchObject({ expectedCash: 10500, openingDifference: 0, cashIn: 0, handoverEntries: first.handoverEntries });
    await pos.closeSession(businessId, active.id, 10500);
    expect(await preview()).not.toHaveProperty('handoverVersion');
  });

  it('does not fund a second withdrawal by moving a counted payment into the handover window', async () => {
    const original = randomUUID();
    const earlier = new Date(date.getTime() - 86400000);
    await db.cancelledPayment.create({ data: { id: original, invoiceId, currencyCode: 'IDR', date: earlier,
      createdAt: earlier, receiptPublicId: randomUUID(), amount: 10000, method: 'cash', receiptInvoiceNumber: 'old',
      receiptBusinessName: 'Private', receiptCustomerName: 'Private', cancelledBy: 'Owner', cancelledByUserId: cashierId } });
    const next = await db.payment.create({ data: {
      invoiceId, currencyCode: 'IDR', date, cashAccountId: drawer, amount: 10000, method: 'cash',
    } });
    const audit = { businessId, userId: cashierId, resource: 'payment', resourceId: original };
    await db.auditLog.createMany({ data: [
      { ...audit, action: 'cancel', changes: JSON.stringify({ currencyCode: 'IDR', cashAccountId: drawer }) },
      { ...audit, action: 'correct', changes: JSON.stringify({ currencyCode: 'IDR', replacementPaymentId: next.id }) },
    ] });
    expect(await preview()).not.toHaveProperty('expectedOpeningCash');
    await expect(counterCash(db, businessId, { code: 'IDR', minorUnit: 0 }, 'in', null,
      { amount: 10001, counterAccountId: drawer }, true)).rejects.toMatchObject({ status: 409 });
    await db.payment.update({ where: { id: next.id }, data: { amount: 9000 } });
    expect(await preview()).toMatchObject({ expectedOpeningCash: 9000,
      handoverEntries: [{ kind: 'out', source: 'payment', amount: 1000 }] });
  });

  it('nets same-day replacements of receipts and credit refunds already in the count', async () => {
    const original = randomUUID();
    await db.cancelledPayment.create({ data: { id: original, invoiceId, currencyCode: 'IDR', date,
      createdAt: closedAt, receiptPublicId: randomUUID(), amount: 800, method: 'cash', receiptInvoiceNumber: 'old',
      receiptBusinessName: 'Private', receiptCustomerName: 'Private', cancelledBy: 'Owner', cancelledByUserId: cashierId } });
    const receipt = await db.payment.create({ data: {
      invoiceId, currencyCode: 'IDR', date, cashAccountId: drawer, amount: 700, method: 'cash',
    } });
    const audit = (resource: string, resourceId: string, action: string, details: object, createdAt = new Date()) =>
      db.auditLog.create({ data: { businessId, userId: cashierId, resource, resourceId, action, createdAt,
        changes: JSON.stringify({ cashAccountId: drawer, currencyCode: 'IDR', ...details }) } });
    await audit('payment', original, 'cancel', { amount: 800 });
    await audit('payment', original, 'correct', { replacementPaymentId: receipt.id });
    const oldRefund = randomUUID();
    await audit('customer-balance', oldRefund, 'refund', { amount: 300 }, closedAt);
    const refund = await db.customerBalanceUse.create({ data: { businessId, currencyCode: 'IDR', sourceInvoiceId: invoiceId,
      date, amount: 250, cashAccountId: drawer, reason: 'Private', actorName: 'Private', payloadHash: 'test',
      requestId: randomUUID(), method: 'cash', kind: 'refund' } });
    await db.customerBalanceReversal.create({ data: { businessId, id: oldRefund, sourceInvoiceId: invoiceId,
      replacementId: refund.id, requestId: randomUUID(), originalRequestId: randomUUID(), payloadHash: 'test',
      originalProof: JSON.stringify({ date: jakartaDateKey(date), kind: 'refund', amount: 300 }), actorName: 'Private', reason: 'Private' } });
    await audit('customer-balance', oldRefund, 'correct', { replacementId: refund.id, oldAmount: 300, amount: 250 });
    const result = await preview();
    expect(result).toMatchObject({ expectedOpeningCash: 9950, handoverEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'out', amount: 100, source: 'payment' }),
      expect.objectContaining({ kind: 'in', amount: 50, source: 'balanceRefund' }),
    ]) });
    expect(result!.handoverEntries).toHaveLength(2);
  });

  it('uses the effective opening day before the first count and rejects unrepresentable historical fractions', async () => {
    const account = await db.openingBalance.create({ data: { businessId, accountKey: 'safe', account: 'Safe',
      kind: 'cash', ...currency, amount: 1000, date } });
    const row = { invoiceId, currencyCode: 'IDR', date, cashAccountId: account.id, amount: 2000, method: 'cash' as const,
      createdAt: new Date(date.getTime() - 86400000) };
    await db.invoice.update({ where: { id: invoiceId }, data: { currencyMinorUnit: 2 } });
    await db.payment.createMany({ data: [row, { ...row, date: new Date(date.getTime() - 1) }] });
    const source = () => counterCash(db, businessId, { code: 'IDR', minorUnit: 0 },
      'in', null, { amount: 20, counterAccountId: account.id }, true);
    expect((await source()).counterBalances).toMatchObject([{ before: 1020, after: 1000 }]);
    await db.payment.create({ data: { ...row, amount: 5 } });
    await expect(source()).rejects.toThrow('ketelitian');
  });

  it('uses signed supplier postings and corrections once for both handover and the source cash check', async () => {
    const order = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Private', orderNumber: randomUUID(),
      orderDate: date, paidAmount: 2000, legacyCashAccountId: drawer } });
    const supplier = (kind: string, amount: number, correctsPaymentId?: string) => db.supplierPayment.create({ data: {
      purchaseOrderId: order.id, kind, amount, correctsPaymentId, date, actorId: cashierId, actorName: 'Private',
      cashAccountId: correctsPaymentId ? null : drawer, requestId: randomUUID(),
    } });
    const paid = await supplier('installment', 2500);
    await supplier('installment_correction', -500, paid.id);
    await supplier('supplier_refund', -300);
    expect(await preview()).toMatchObject({ expectedOpeningCash: 8300, handoverEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'out', source: 'supplierPayment', amount: 2500 }),
      expect.objectContaining({ kind: 'in', source: 'supplierPayment', amount: 500 }),
      expect.objectContaining({ kind: 'in', source: 'supplierRefund', amount: 300 }),
    ]) });
    const spend = (amount: number) => counterCash(db, businessId, { code: 'IDR', minorUnit: 0 },
      'in', null, { amount, counterAccountId: drawer }, true);
    await expect(spend(8301)).rejects.toThrow('Saldo kas asal tidak cukup');
    expect((await spend(8300)).counterBalances).toMatchObject([{ before: 8300, after: 0 }]);
  });

  it('attributes only the portion reversed after closing to the original refund account', async () => {
    const refund = (amount: number, createdAt: Date, cashAccountId?: string) => db.salesReturn.create({ data: {
      businessId, invoiceId, cashAccountId, currencyCode: 'IDR', returnNumber: randomUUID(), publicId: randomUUID(),
      actorId: cashierId, reason: 'Private', payloadHash: 'test', requestId: randomUUID(), createdAt,
      total: amount, refundAmount: amount, creditAmount: 0, remainingAfter: 0,
    } });
    const original = await refund(400, closedAt, drawer);
    const replacement = await refund(250, new Date());
    await db.salesReturn.update({ where: { id: original.id }, data: { reversedAt: new Date(), replacementId: replacement.id } });
    await refund(75, new Date(), drawer);
    const result = await preview();
    expect(result).toMatchObject({ expectedOpeningCash: 10075, handoverEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'in', source: 'saleRefund', amount: 150 }),
      expect.objectContaining({ kind: 'out', source: 'saleRefund', amount: 75 }),
    ]) });
    expect(result!.handoverEntries).toHaveLength(2);
  });
});
