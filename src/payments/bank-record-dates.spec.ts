import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { expenseFromStatement } from './bank-expense';
import { entryVersion, withReceipt, type EntryWithReceipt } from './bank-match';
import { findRecords, linkRecord } from './bank-records';
import { BankReconciliationService } from './bank-reconciliation.service';
import { PaymentsService } from './payments.service';

describe('matching existing bank records across posting dates', () => {
  let db: PrismaService, directory: string, businessId: string, userId: string, bank: string, other: string;
  const date = new Date('2026-01-31T17:00:00Z'); // Feb 1 at midnight in Jakarta
  const first = new Date('2026-01-28T17:00:00Z');
  const last = new Date('2026-02-04T16:59:59.999Z');
  const currencyCode = 'IDR', currencyMinorUnit = 0;
  const description = 'Biaya kurir';

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-bank-record-dates-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: currencyCode, name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  beforeEach(async () => {
    ({ id: businessId, userId } = await db.business.create({ data: { name: 'Kedai',
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } } } }));
    const open = (account: string) => db.openingBalance.create({ data: { businessId, account, accountKey: account,
      kind: 'bank', amount: 0, date: new Date('2026-01-01'), currencyCode, currencyMinorUnit } });
    bank = (await open('bca')).id;
    other = (await open('bri')).id;
  });

  const statement = (amount = 6500, direction = 'outgoing') => db.bankStatementEntry.create({ data: {
    businessId, reference: randomUUID(), description, account: 'bca', accountKey: 'bca',
    date, amount, currencyCode, currencyMinorUnit, direction,
  }, include: withReceipt });
  const expense = (when: Date, cashAccountId = bank) => db.expense.create({ data: { businessId, date: when,
    description, amount: 6500, currencyCode, categoryType: 'operational', cashAccountId } });
  const close = () => db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-02' } });
  function preview(entry: EntryWithReceipt) {
    const input = { categoryType: 'operational' as const, description, expectedVersion: entryVersion(entry) };
    return {
      check: () => db.$transaction(tx => expenseFromStatement(tx, userId, entry, input)),
      save: (reviewVersion: string, acceptWarnings?: boolean, separateExpense?: boolean) => db.$transaction(tx => expenseFromStatement(tx,
        userId, entry, input, { ...input, requestId: randomUUID(), reviewVersion, acceptWarnings, separateExpense })),
    };
  }

  it('includes both ends of the seven-day WIB window, sorts nearest first and never moves book dates', async () => {
    const entry = await statement();
    await expense(new Date(first.getTime() - 1));
    await expense(new Date(last.getTime() + 1));
    await expense(first, other);
    const start = await expense(first);
    const end = await expense(last);
    const yesterday = await expense(new Date(date.getTime() - 1));
    const today = await expense(date);
    const candidates = await findRecords(db, entry);
    expect(candidates.map(r => r.date)).toEqual(['2026-02-01', '2026-01-31', '2026-01-29', '2026-02-04']);
    expect(candidates.map(r => r.id)).toEqual([today.id, yesterday.id, start.id, end.id]);
    const input = { id: start.id, kind: 'expense', expectedVersion: entryVersion(entry) };
    await close();
    const match = await db.$transaction(tx => linkRecord(tx, entry, userId, input));
    const linked = await db.bankStatementEntry.findUniqueOrThrow({ where: { id: entry.id }, include: withReceipt });
    expect(await linkRecord(db, linked, userId, input)).toEqual(match);
    expect(await findRecords(db, await statement())).not.toContainEqual(expect.objectContaining({ id: start.id }));
    await db.$transaction(tx => linkRecord(tx, linked, userId, { expectedVersion: match.version, reason: 'Salah pilih' }));
    expect(await db.expense.findUnique({ where: { id: start.id } })).toEqual(start);
    expect((await db.bankStatementEntry.findUniqueOrThrow({ where: { id: entry.id } })).date).toEqual(date);
    await expect(preview(await statement(8000)).check()).rejects.toMatchObject({ status: 409 });
  });

  it('requires explicit confirmation of nearby candidates and binds the warning to their identity', async () => {
    const entry = await statement();
    const { check, save } = preview(entry);
    const earlier = await expense(first);
    const initial = await check();
    if (!('reviewVersion' in initial)) throw new Error('Expected preview');
    expect(initial).toMatchObject({ existingCount: 0, nearbyCount: 1, possibleDuplicate: false });
    await expect(save(initial.reviewVersion)).rejects.toMatchObject({ status: 409 });
    // An older client only knows about the duplicate bank import checkbox.
    await expect(save(initial.reviewVersion, true)).rejects.toMatchObject({ status: 409 });
    await db.expense.delete({ where: { id: earlier.id } });
    await expense(first);
    await expect(save(initial.reviewVersion, false, true)).rejects.toMatchObject({ status: 409 });
    const fresh = await check();
    if (!('reviewVersion' in fresh)) throw new Error('Expected preview');
    await expect(save(fresh.reviewVersion, false, true)).resolves.toMatchObject({ status: 'matched', recordKind: 'expense' });
    expect(await db.expense.count({ where: { businessId } })).toBe(2);
    await expense(date);
    const repeat = preview(await statement());
    const blocked = await repeat.check();
    if (!('reviewVersion' in blocked)) throw new Error('Expected preview');
    expect(blocked).toMatchObject({ existingCount: 1, nearbyCount: 1 });
    await expect(repeat.save(blocked.reviewVersion, true, true)).rejects.toMatchObject({ status: 409 });
  });

  it('protects principal, fee and inclusive debit across dates, and keeps a locked original pair intact', async () => {
    const t = await db.internalTransfer.create({ data: { businessId, date: first, sourceId: bank, targetId: other,
      currencyCode, amount: 100000, fee: 6500, actorId: userId, requestId: randomUUID(), payloadHash: 'fixture' } });
    for (const amount of [100000, 6500, 106500]) {
      await expect(preview(await statement(amount)).check()).rejects.toThrow(/transfer internal/);
    }
    const pair = await Promise.all(['internalOut', 'internalIn'].map((recordKind, i) =>
      db.bankStatementEntry.create({ data: { businessId, date, reference: randomUUID(), description,
        account: i ? 'bri' : 'bca', accountKey: i ? 'bri' : 'bca', currencyCode, currencyMinorUnit,
        direction: i ? 'incoming' : 'outgoing', amount: i ? 100000 : 106500, recordKind, recordId: t.id }, include: withReceipt })));
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    await expect(db.$transaction(tx => linkRecord(tx, pair[1], userId,
      { expectedVersion: entryVersion(pair[1]), reason: 'Keliru' }))).rejects.toMatchObject({ status: 409 });
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: t.id } })).toBe(2);
  });

  it('keeps the transfer fee guard active even when a nearby expense exists', async () => {
    await expense(first);
    const transfer = await db.internalTransfer.create({ data: { businessId, date, sourceId: bank, targetId: other,
      currencyCode, amount: 100000, fee: 6500, actorId: userId, requestId: randomUUID(), payloadHash: 'fixture' } });
    const { check } = preview(await statement());
    await expect(check()).rejects.toThrow(/transfer internal/);
    await db.internalTransfer.update({ where: { id: transfer.id }, data: { cancelledAt: new Date() } });
    await expect(check()).resolves.toMatchObject({ existingCount: 0, nearbyCount: 1 });
  });

  it('suggests active transferred customer balance and sales refunds on the original dates only', async () => {
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: 'INV-1',
      publicId: randomUUID(), issueDate: first, dueDate: first, currencyCode, currencyMinorUnit, subtotal: 6500, total: 6500, status: 'paid' } });
    const balance = await db.customerBalanceUse.create({ data: { businessId, sourceInvoiceId: invoice.id,
      requestId: randomUUID(), payloadHash: 'fixture', kind: 'refund', method: 'transfer', date: first,
      amount: 6500, currencyCode, reason: 'Saldo', actorName: 'Pemilik', cashAccountId: bank } });
    const refund = (reversedAt?: Date) => db.salesReturn.create({ data: { businessId, invoiceId: invoice.id,
      publicId: randomUUID(), requestId: randomUUID(), payloadHash: 'fixture', returnNumber: randomUUID(), actorId: userId,
      reason: 'Retur', currencyCode, total: 6500, creditAmount: 0, refundAmount: 6500, remainingAfter: 0,
      refundMethod: 'transfer', cashAccountId: bank, createdAt: last, reversedAt } });
    await refund(new Date('2026-02-07'));
    const active = await refund();
    expect(await findRecords(db, await statement())).toMatchObject([
      { id: balance.id, kind: 'customerRefund', date: '2026-01-29' },
      { id: active.id, kind: 'customerRefund', date: '2026-02-04' },
    ]);
  });

  it('finds supplier payments and incoming transfer refunds on a different WIB day', async () => {
    const purchases = new PurchaseOrdersService(db);
    const { id } = await purchases.create(businessId, { vendorName: 'Pemasok', orderDate: '2026-01-01',
      paymentTerms: 'credit', dueDate: '2026-03-01', items: [{ description: 'Tepung', qty: 2, unitPrice: 6500 }] });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(first.getTime());
    try {
      await purchases.receiveStock(businessId, id);
      const payment = await purchases.paySupplier(businessId, id, { date: '2026-01-29', amount: 13000,
        expectedRemainingAmount: 13000, requestId: randomUUID(), cashAccountId: bank });
      const line = payment.history[0].items[0];
      const result = await purchases.returnPurchase(businessId, id, Number(line.id), { mode: 'refund', qty: 1,
        requestId: randomUUID(), expectedVersion: line.returnVersion, reason: 'Rusak' });
      const claim = result.returns[0];
      clock.mockReturnValue(last.getTime());
      await purchases.settleReturn(businessId, id, claim.id, { requestId: randomUUID(), date: '2026-02-04',
        refundMethod: 'transfer', cashAccountId: bank, amount: 6500, expectedVersion: claim.settlementVersion });
    } finally { clock.mockRestore(); }
    expect(await findRecords(db, await statement(13000))).toMatchObject([
      { kind: 'supplierPayment', date: '2026-01-29', amount: 13000 },
    ]);
    const entry = await statement(6500, 'incoming');
    const records = await findRecords(db, entry);
    expect(records).toMatchObject([
      { kind: 'supplierRefund', date: '2026-02-04', amount: 6500 },
    ]);
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: 'REFUND',
      publicId: randomUUID(), issueDate: first, dueDate: first, currencyCode, currencyMinorUnit, subtotal: 6500, total: 6500, status: 'sent' } });
    const service = new BankReconciliationService(db, new PaymentsService(db));
    const another = await statement(6500, 'incoming');
    const read = async () => (await service.candidates(businessId, another.id, '', 1, 10)).data[0];
    await expect(service.confirm(businessId, userId, another.id, invoice.id)).rejects.toMatchObject({ status: 409 });
    expect(await read()).toMatchObject({ sourceWarning: { records: [
      { kind: 'supplierRefund', date: '2026-02-04', label: expect.stringContaining('Pemasok') },
    ] } });
    await db.$transaction(tx => linkRecord(tx, entry, userId,
      { id: records[0].id, kind: 'supplierRefund', expectedVersion: entryVersion(entry) }));
    expect(await read()).not.toHaveProperty('sourceWarning');
    await expect(service.confirm(businessId, userId, another.id, invoice.id)).resolves.toMatchObject({ status: 'matched' });
  });
});
