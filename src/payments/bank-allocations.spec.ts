import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { InvoicesModule } from '../invoices/invoices.module';
import { PdfModule } from '../pdf/pdf.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsModule } from '../reports/reports.module';
import { cashBook } from '../reports/cash-book';
import { TaxModule } from '../tax/tax.module';
import { PaymentsModule } from './payments.module';

describe('one incoming bank transfer split across invoices over HTTP', () => {
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  const base = '/bank-reconciliation';
  const day = '2026-02-01';
  const issueDate = new Date('2026-01-15');
  const startWib = new Date('2026-01-31T17:00:00Z');
  let businessId: string, customerId: string, owner: string;
  type Part = { invoiceId: string; amount: number };
  type Link = Part & { invoiceNumber: string; receiptPublicId: string; receiptNumber: string };
  type Row = { id: string; version: string; allocations: Link[] };

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-bank-split-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [
      PrismaModule, PaymentsModule, PdfModule, InvoicesModule, ReportsModule, TaxModule,
    ],
      providers: [JwtStrategy] }).overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const business = await db.business.create({ data: { name: 'Toko',
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const customer = await db.customer.create({ data: { name: 'Dian', businessId: business.id } });
    return { businessId: business.id, customerId: customer.id, owner: jwt.sign({
      sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access',
    }) };
  }
  beforeEach(async () => { ({ businessId, customerId, owner } = await shop()); });

  function invoice(invoiceNumber: string, total = 600, options: {
    customerId?: string; businessId?: string; currencyCode?: string; currencyMinorUnit?: number; status?: InvoiceStatus;
  } = {}) {
    return db.invoice.create({ data: {
      businessId, customerId, invoiceNumber, publicId: randomUUID(), issueDate, dueDate: startWib,
      total, subtotal: total, status: 'sent', currencyCode: 'IDR', currencyMinorUnit: 0, ...options,
    } });
  }
  const part = (invoice: { id: string }, amount: number): Part => ({ invoiceId: invoice.id, amount });
  async function call(path: string, method = 'GET', data?: object, bearer = owner) {
    const response = await fetch(origin + path, { method, body: data && JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) } });
    return { status: response.status, body: await response.json() };
  }
  const post = (row: Row, body: object, preview = false, bearer = owner) =>
    call(base + '/' + row.id + '/allocations' + (preview ? '/preview' : ''), 'POST', body, bearer);
  const candidates = (row: Row, query = '', bearer = owner) =>
    call(base + '/' + row.id + '/allocation-candidates' + query, 'GET', undefined, bearer);
  const payments = () => db.payment.findMany({ where: { invoice: { businessId } }, orderBy: { id: 'asc' } });
  const balance = async (invoice: { publicId: string }) => (await call('/invoices/public/' + invoice.publicId, 'GET', undefined, '')).body.data;
  const receipt = async (line: Link) => (await call('/receipts/public/' + line.receiptPublicId, 'GET', undefined, '')).body.data;
  const allocation = (row: Row, invoice: { id: string }) => row.allocations.find(a => a.invoiceId === invoice.id)!;
  async function statement(amount = '500', currencyCode = 'IDR'): Promise<Row> {
    const reference = randomUUID();
    const csv = 'date,reference,amount,currency\n' + [day, reference, amount, currencyCode].join(',');
    const mapping = { mode: 'signed', includeOutgoing: true, dateFormat: 'iso', numberFormat: 'plain',
      defaultCurrency: 'IDR', columns: { date: 'date', reference: 'reference', amount: 'amount', currency: 'currency' } };
    const imported = await call(base + '/import', 'POST', { account: 'Bank', csv, mapping });
    expect(imported.body.data.imported).toBe(1);
    return (await call(base)).body.data.find((r: { reference: string }) => r.reference === reference);
  }
  async function review(row: Row, allocations: Part[], reason?: string) {
    const input = { expectedVersion: row.version, allocations };
    const result = await post(row, input, true);
    expect(result.status).toBe(201);
    const { reviewVersion, lines } = result.body.data;
    expect(reviewVersion).toEqual(expect.any(String));
    expect(Array.isArray(lines)).toBe(true);
    return { ...input, reviewVersion, reason };
  }
  async function save(row: Row, input: object): Promise<Row> {
    const result = await post(row, input);
    expect(result.status).toBe(201);
    return result.body.data;
  }

  const manual = (inv: { id: string }, amount: number, date = startWib, cashAccountId?: string) =>
    db.payment.create({ data: { invoiceId: inv.id, amount, date, method: 'transfer', currencyCode: 'IDR', cashAccountId } });
  const receipts = (row: Row, data: object, commit = false, bearer = owner) =>
    call(base + '/' + row.id + '/receipts' + (commit ? '' : '/preview'), 'POST', data, bearer);

  it('links existing receipts to one statement across months, then detaches them without cancelling payments', async () => {
    const bank = await openBank(issueDate);
    const a = await invoice('KEEP-A', 200, { status: 'paid' });
    const b = await invoice('KEEP-B', 600, { status: 'partial' });
    const first = await manual(a, 200, new Date('2026-01-28T17:00:00Z'));
    const second = await manual(b, 300, startWib, bank.id);
    const before = await payments();
    const row = await statement();
    const other = await statement();
    const path = base + '/' + row.id;
    const options = (await call(path + '/receipt-candidates?q=keep-a')).body;
    expect(options.meta).toMatchObject({ total: 1 });
    expect(options.data).toMatchObject([{ paymentId: first.id, customerId, invoiceNumber: 'KEEP-A',
      amount: 200, paymentDate: '2026-01-29', receiptNumber: expect.stringMatching(/^KWT-/) }]);
    expect(options.data[0].receiptPublicId).toBeUndefined();
    const paymentIds = [second.id, first.id];
    const input = { expectedVersion: row.version, paymentIds };
    const preview = (await receipts(row, input)).body.data;
    expect(preview.lines).toHaveLength(2);
    const competing = { ...input, expectedVersion: other.version };
    const reviewed = (await receipts(other, competing)).body.data;
    const submit = { ...input, reviewVersion: preview.reviewVersion };
    const checkLink = async (body: object) => (await call(path + '/receipts/status', 'POST', body)).body.data;
    expect(await checkLink(submit)).toEqual({ status: 'missing' });
    const [saved, retry] = await Promise.all([receipts(row, submit, true), receipts(row, submit, true)]);
    expect(await checkLink(submit)).toEqual({ status: 'saved' });
    expect(await checkLink({ ...submit, reviewVersion: 'a'.repeat(64) })).toEqual({ status: 'changed' });
    expect(saved.status).toBe(201);
    expect(retry).toEqual(saved);
    const linked = saved.body.data;
    expect(linked).toMatchObject({ status: 'matched', recordKind: 'receipts', allocations: [
      { amount: 200, receiptPublicId: first.receiptPublicId }, { amount: 300, receiptPublicId: second.receiptPublicId },
    ] });
    expect((await receipts(other, { ...competing, reviewVersion: reviewed.reviewVersion }, true)).status).toBe(409);
    expect((await call(base + '/' + other.id + '/receipt-candidates')).body.data).toEqual([]);
    expect((await post(linked, { expectedVersion: linked.version, allocations: [] }, true)).status).toBe(409);
    expect((await candidates(linked)).body.data).toEqual([]);
    expect(await payments()).toEqual(before);
    expect(await balance(a)).toMatchObject({ status: 'paid', remaining: 0 });
    expect(await balance(b)).toMatchObject({ status: 'partial', remaining: 300 });
    const january = await cashBook(db, businessId,
      { currencyCode: 'IDR', currencyMinorUnit: 0, catalogMinorUnit: 0, assets: { cash: 200 } }, startWib);
    expect(january).toMatchObject({ difference: 0, accounts: [{ id: bank.id, statement: { count: 0 },
      book: { balance: 200, entries: [{ id: first.id, linked: true }] } }] });
    const unlink = { expectedVersion: linked.version, paymentIds: [] };
    const check = (await receipts(linked, unlink)).body.data;
    expect(check.lines).toEqual(preview.lines);
    const detach = { ...unlink, reviewVersion: check.reviewVersion };
    expect((await receipts(linked, detach, true)).status).toBe(400);
    const undo = { ...detach, reason: 'Bukti rekening berbeda' };
    expect(await checkLink(undo)).toEqual({ status: 'missing' });
    const result = await receipts(linked, undo, true);
    expect(await checkLink(undo)).toEqual({ status: 'saved' });
    expect(await checkLink(submit)).toEqual({ status: 'changed' });
    expect(result.body.data).toMatchObject({ status: 'unmatched', recordKind: null, allocations: [] });
    expect(await receipts(linked, undo, true)).toEqual(result);
    expect((await receipts(row, submit, true)).status).toBe(409);
    expect(await payments()).toEqual(before);
    expect((await call(path + '/history')).body.data).toMatchObject([
      { action: 'unlinkReceipts', reason: undo.reason }, { action: 'linkReceipts', lines: [
        { invoiceNumber: 'KEEP-A', amount: 200, receiptEffect: 'keep' },
        { invoiceNumber: 'KEEP-B', amount: 300, receiptEffect: 'keep' },
      ] },
    ]);
  });

  it('requires an exact receipt group, same customer, compatible bank and current open dates', async () => {
    const row = await statement();
    const a = await invoice('FIRST', 1000, { status: 'partial' });
    const b = await invoice('SECOND', 600, { status: 'partial' });
    const other = await db.customer.create({ data: { businessId, name: 'Budi' } });
    const c = await invoice('THIRD', 1000, { customerId: other.id, status: 'partial' });
    const first = await manual(a, 200, new Date(startWib.getTime() - 1));
    const second = await manual(b, 300);
    const anotherBank = await db.openingBalance.create({ data: { businessId, account: 'Other', accountKey: 'other',
      currencyCode: 'IDR', currencyMinorUnit: 0, kind: 'bank', amount: 0, date: issueDate } });
    const wrongBank = await manual(b, 300, startWib, anotherBank.id);
    const late = await manual(b, 300, new Date('2026-02-04T17:00:00Z'));
    const wrongOwner = await shop();
    const foreign = await manual(await invoice('FOREIGN', 500, { businessId: wrongOwner.businessId,
      customerId: wrongOwner.customerId, status: 'partial' }), 300);
    const input = { expectedVersion: row.version, paymentIds: [first.id, second.id] };
    expect((await receipts(row, input, false, wrongOwner.owner)).status).toBe(404);
    for (const id of [first.id, (await manual(a, 300)).id, (await manual(c, 300)).id, (await manual(b, 299)).id,
      wrongBank.id, late.id, foreign.id, true]) {
      expect([400, 409]).toContain((await receipts(row, { ...input, paymentIds: [first.id, id] })).status);
    }
    const candidates = (await call(base + '/' + row.id + '/receipt-candidates?q=SECOND')).body.data;
    expect(candidates).toHaveLength(2);
    const preview = (await receipts(row, input)).body.data;
    const submit = { ...input, reviewVersion: preview.reviewVersion };
    await db.payment.update({ where: { id: second.id }, data: { date: new Date('2026-02-02') } });
    expect((await receipts(row, submit, true)).status).toBe(409);
    const reviewed = (await receipts(row, input)).body.data;
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    const locked = await receipts(row, { ...input, reviewVersion: reviewed.reviewVersion }, true);
    expect(locked.status).toBe(409);
    expect(locked.body.message).toMatch(/2026-01 WIB sudah ditutup/);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
    await openBank(startWib);
    const early = await receipts(row, input);
    expect(early.status).toBe(409);
    expect(early.body.message).toMatch(/saldo awal/);
    expect(await db.bankAllocation.count({ where: { entryId: row.id } })).toBe(0);
  });

  it('links receipts using statement precision and never treats a generated allocation as detachable', async () => {
    const legacy = await invoice('OLD', 12, { status: 'paid', currencyCode: 'USD' });
    const cents = await invoice('CENTS', 250, { status: 'paid', currencyCode: 'USD', currencyMinorUnit: 2 });
    const usd = (invoiceId: string, amount: number, receiptExcessAmount?: number) =>
      db.payment.create({ data: { invoiceId, amount, currencyCode: 'USD', method: 'transfer', date: startWib, receiptExcessAmount } });
    const first = await usd(legacy.id, 13, 1), second = await usd(cents.id, 250);
    const row = await statement('15.50', 'USD');
    const link = { paymentIds: [first.id, second.id], expectedVersion: row.version };
    const { reviewVersion } = (await receipts(row, link)).body.data;
    const result = await receipts(row, { ...link, reviewVersion }, true);
    expect(result.body.data.allocations).toMatchObject([
      { invoiceNumber: 'CENTS', amount: 250 }, { invoiceNumber: 'OLD', amount: 1300, excess: 100 },
    ]);
    expect((await post(result.body.data, { expectedVersion: result.body.data.version, allocations: [] }, true)).status).toBe(409);
    const split = await statement();
    const a = await invoice('NEW-A'), b = await invoice('NEW-B');
    const generated = await save(split, await review(split, [part(a, 300), part(b, 200)]));
    const detach = { paymentIds: [], expectedVersion: generated.version };
    expect((await receipts(generated, detach)).status).toBe(409);
    expect(await db.bankAllocation.count({ where: { entryId: generated.id } })).toBe(2);
  });

  it('replays one split, preserves unchanged receipts on correction and cancels the complete allocation atomically', async () => {
    const a = await invoice('INV-A', 200);
    const b = await invoice('INV-B', 450);
    const c = await invoice('INV-C', 300);
    const row = await statement();
    const original = await review(row, [part(a, 200), part(b, 300)]);
    const checkSplit = async (body: object) => (await call(base + '/' + row.id + '/allocations/status', 'POST', body)).body.data;
    expect(await checkSplit(original)).toEqual({ status: 'missing' });
    expect(await payments()).toHaveLength(0);
    const [matched, retry] = await Promise.all([save(row, original), save(row, original)]);
    expect(retry).toEqual(matched);
    expect(matched).toMatchObject({ status: 'matched', amount: 500 });
    expect(await checkSplit(original)).toEqual({ status: 'saved' });
    expect(await checkSplit({ ...original, allocations: [part(a, 150), part(b, 350)] })).toEqual({ status: 'changed' });
    expect(matched.allocations).toHaveLength(2);
    expect((await call(base + '?status=unmatched')).body.meta.unmatched).toBe(0);
    const first = allocation(matched, a);
    const second = allocation(matched, b);
    expect(first).toMatchObject({ invoiceNumber: a.invoiceNumber, amount: 200 });
    expect(await receipt(first)).toMatchObject({ receiptNumber: first.receiptNumber, amount: 200, currentRemaining: 0 });
    expect(await receipt(second)).toMatchObject({ receiptNumber: second.receiptNumber, amount: 300, currentRemaining: 150 });
    expect(await balance(a)).toMatchObject({ status: 'paid', remaining: 0 });
    expect(await balance(b)).toMatchObject({ status: 'partial', remaining: 150 });
    const rows = await payments();
    expect(rows).toHaveLength(2);
    const payment = rows.find(r => r.invoiceId === a.id)!;
    const path = '/invoices/' + a.id + '/payments/' + payment.id;
    expect((await call(path, 'DELETE')).status).toBe(409);
    expect((await call(path + '/cancel', 'POST', { reason: 'Batal sendiri' })).status).toBe(409);
    expect((await call(base + '/' + row.id + '/confirm', 'POST', { invoiceId: c.id })).status).toBe(409);
    expect(await payments()).toEqual(rows);
    const changed = await review(matched, [part(a, 200), part(b, 100), part(c, 200)], 'Salah alokasi');
    expect(await checkSplit(changed)).toEqual({ status: 'missing' });
    expect(await payments()).toEqual(rows);
    expect((await post(matched, { ...changed, reason: ' ' })).status).toBe(400);
    expect((await post(matched, { ...changed, reason: true })).status).toBe(400);
    const corrected = await save(matched, changed);
    expect(await checkSplit(changed)).toEqual({ status: 'saved' });
    expect(await checkSplit(original)).toEqual({ status: 'changed' });
    expect(await save(matched, changed)).toEqual(corrected);
    expect(allocation(corrected, a)).toEqual(first);
    expect(allocation(corrected, b).receiptPublicId).not.toBe(second.receiptPublicId);
    expect(await receipt(second)).toMatchObject({ status: 'cancelled', currentRemaining: 350 });
    expect(await receipt(allocation(corrected, b))).toMatchObject({ amount: 100, currentRemaining: 350 });
    expect(await receipt(allocation(corrected, c))).toMatchObject({ amount: 200, currentRemaining: 100 });
    expect(await payments()).toHaveLength(3);
    expect((await post(row, original)).status).toBe(409);
    const undo = await review(corrected, [], 'Mutasi perlu diperiksa ulang');
    const undone = await save(corrected, undo);
    expect(await save(corrected, undo)).toEqual(undone);
    expect(undone).toMatchObject({ status: 'unmatched', allocations: [] });
    expect((await call(base + '?status=unmatched')).body.meta.unmatched).toBe(1);
    expect(await payments()).toHaveLength(0);
    expect(await db.cancelledPayment.count({ where: { invoice: { businessId } } })).toBe(4);
    for (const inv of [a, b, c]) {
      expect(await balance(inv)).toMatchObject({ status: 'sent', remaining: Number(inv.total), receipts: [] });
      expect(await receipt(allocation(corrected, inv))).toMatchObject({ status: 'cancelled' });
    }
    expect((await post(row, original)).status).toBe(409);
    const history = (await call(base + '/' + row.id + '/history')).body;
    expect(history.meta.total).toBe(3);
    expect(history.data).toMatchObject([
      { action: 'unallocate', reason: undo.reason }, { action: 'reallocate', reason: changed.reason }, { action: 'allocate' },
    ]);
  });

  it('posts one explicit surplus, preserves its receipt on unrelated corrections and removes unused credit on reversal', async () => {
    const a = await invoice('EX-A', 600000);
    const b = await invoice('EX-B', 700000);
    const c = await invoice('EX-C', 700000);
    const row = await statement('1500000');
    const input = { expectedVersion: row.version, allocations: [part(a, 600000), part(b, 700000)], excessInvoiceId: a.id };
    const preview = await post(row, input, true);
    expect(preview.status).toBe(201);
    expect(preview.body.data.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoiceId: a.id, amount: 800000, excess: 200000, remainingAfter: 0 }),
      expect.objectContaining({ invoiceId: b.id, amount: 700000, remainingAfter: 0 }),
    ]));
    const confirm = { ...input, reviewVersion: preview.body.data.reviewVersion };
    expect((await post(row, { ...confirm, excessInvoiceId: b.id })).status).toBe(409);
    expect(await payments()).toHaveLength(0);
    const [matched, replay] = await Promise.all([save(row, confirm), save(row, confirm)]);
    expect(replay).toEqual(matched);
    const first = allocation(matched, a);
    expect(first).toMatchObject({ amount: 800000, excess: 200000 });
    expect(await receipt(first)).toMatchObject({ amount: 800000, excessAmount: 200000, remainingAfter: 0 });
    expect((await call('/reports/balance-sheet')).body.data).toMatchObject({
      assets: { cash: 1500000 }, liabilities: { customerBalances: 200000 },
    });
    const edit = { expectedVersion: matched.version, allocations: [part(a, 600000), part(c, 700000)], excessInvoiceId: a.id };
    const reviewed = (await post(matched, edit, true)).body.data;
    expect(reviewed.lines).toContainEqual(expect.objectContaining({
      invoiceId: a.id, previousExcess: 200000, excess: 200000, receiptEffect: 'keep',
    }));
    const corrected = await save(matched, { ...edit, reviewVersion: reviewed.reviewVersion, reason: 'Perbaiki faktur kedua' });
    expect(allocation(corrected, a)).toEqual(first);
    expect(await receipt(allocation(matched, b))).toMatchObject({ status: 'cancelled' });
    expect(await payments()).toHaveLength(2);
    const undo = await review(corrected, [], 'Batalkan penerimaan');
    await save(corrected, undo);
    expect(await receipt(first)).toMatchObject({ status: 'cancelled', currentRemaining: 600000 });
    expect(await db.cancelledPayment.findUnique({ where: { receiptPublicId: first.receiptPublicId } }))
      .toMatchObject({ receiptExcessAmount: 200000n });
    expect(await payments()).toHaveLength(0);
    expect((await call('/reports/balance-sheet')).body.data).toMatchObject({
      assets: { cash: 0 }, liabilities: { customerBalances: 0 },
    });
    const history = (await call(base + '/' + row.id + '/history')).body.data;
    expect(history[0].lines).toContainEqual(expect.objectContaining({ invoiceNumber: 'EX-A', previousExcess: 200000 }));
  });

  it('requires a fully covered, explicitly selected invoice and blocks corrections after credit use', async () => {
    const a = await invoice('CREDIT-A', 100);
    const b = await invoice('CREDIT-B', 300);
    const c = await invoice('CREDIT-C', 500);
    const row = await statement();
    const split = { expectedVersion: row.version, allocations: [part(a, 100), part(b, 300)] };
    for (const excessInvoiceId of [undefined, null, c.id, true, [a.id]]) {
      expect((await post(row, { ...split, excessInvoiceId }, true)).status).toBe(400);
    }
    expect((await post(row, { ...split, allocations: [], excessInvoiceId: a.id }, true)).status).toBe(400);
    expect((await post(row, { ...split, allocations: [part(a, 99), part(b, 300)], excessInvoiceId: a.id }, true)).status).toBe(409);
    const matched = await save(row, await review(row, [part(a, 100), part(c, 400)]));
    const edit = { ...split, expectedVersion: matched.version, excessInvoiceId: b.id };
    const reviewed = (await post(matched, edit, true)).body.data;
    const corrected = await save(matched, { ...edit, reviewVersion: reviewed.reviewVersion, reason: 'Pilih faktur B' });
    expect(allocation(corrected, a)).toEqual(allocation(matched, a));
    expect(await receipt(allocation(corrected, b))).toMatchObject({ amount: 400, excessAmount: 100 });
    const undo = await review(corrected, [], 'Batalkan');
    await db.customerBalanceUse.create({ data: { businessId, sourceInvoiceId: b.id, kind: 'refund', amount: 25,
      currencyCode: 'IDR', date: startWib, requestId: randomUUID(), payloadHash: 'test', reason: 'Refund', actorName: 'Owner', method: 'cash' } });
    expect((await post(corrected, undo)).status).toBe(409);
    expect(await payments()).toHaveLength(2);
    expect((await call('/reports/balance-sheet')).body.data.liabilities.customerBalances).toBe(75);
  });

  it('keeps surplus in bank units and refuses a fractional posting or a stale review', async () => {
    const old = await invoice('EX-USD-OLD', 12, { currencyCode: 'USD' });
    const cents = await invoice('EX-USD-NEW', 250, { currencyCode: 'USD', currencyMinorUnit: 2 });
    const row = await statement('15.50', 'USD');
    const input = { expectedVersion: row.version, allocations: [part(old, 1200), part(cents, 250)], excessInvoiceId: old.id };
    expect((await post(row, { ...input, allocations: [part(old, 1200), part(cents, 249)] }, true)).status).toBe(409);
    const reviewed = (await post(row, input, true)).body.data;
    expect(reviewed.lines).toContainEqual(expect.objectContaining({ invoiceId: old.id, amount: 1300, excess: 100, posting: 13 }));
    const changed = await db.payment.create({ data: { invoiceId: old.id, amount: 1, currencyCode: 'USD', date: startWib, method: 'cash' } });
    expect((await post(row, { ...input, reviewVersion: reviewed.reviewVersion })).status).toBe(409);
    expect(await payments()).toEqual([changed]);
    const updated = { ...input, allocations: [part(old, 1100), part(cents, 250)] };
    const check = (await post(row, updated, true)).body.data;
    const matched = await save(row, { ...updated, reviewVersion: check.reviewVersion });
    expect(allocation(matched, old)).toMatchObject({ amount: 1300, excess: 200 });
    expect(await receipt(allocation(matched, old))).toMatchObject({ amount: 13, excessAmount: 2 });
  });

  it('uses statement minor units for candidate capacity and exact historical conversions', async () => {
    const old = await invoice('USD-OLD', 12, { currencyCode: 'USD' });
    const cents = await invoice('USD-NEW', 275, { currencyCode: 'USD', currencyMinorUnit: 2 });
    await invoice('USD-DRAFT', 99, { currencyCode: 'USD', status: 'draft' });
    await invoice('USD-OTHER-CURRENCY');
    const row = await statement('13.25', 'USD');
    const ids = [];
    for (const page of [1, 2]) {
      const result = await candidates(row, '?q=USD-&page=' + page + '&pageSize=1');
      expect(result.body.meta).toMatchObject({ page, pageSize: 1, total: 2 });
      ids.push(result.body.data[0]);
    }
    expect(ids).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoiceId: old.id, invoiceNumber: 'USD-OLD', customerId, customerName: 'Dian', available: 1200 }),
      expect.objectContaining({ invoiceId: cents.id, available: 275 }),
    ]));
    const fractional = { expectedVersion: row.version, allocations: [part(old, 1199), part(cents, 126)] };
    expect([400, 409]).toContain((await post(row, fractional, true)).status);
    const input = await review(row, [part(old, 1200), part(cents, 125)]);
    const matched = await save(row, input);
    expect(allocation(matched, old).amount).toBe(1200);
    expect(await receipt(allocation(matched, old))).toMatchObject({ amount: 12, currencyMinorUnit: 0, currentRemaining: 0 });
    expect(await receipt(allocation(matched, cents))).toMatchObject({ amount: 125, currencyMinorUnit: 2, currentRemaining: 150 });
    expect((await candidates(matched, '?q=USD-OLD')).body.data).toMatchObject([{ invoiceId: old.id, available: 1200 }]);
  });

  it('rejects invalid amounts and line counts, duplicate invoices, other customers, tenants, roles and outgoing entries', async () => {
    const a = await invoice('LOCAL-A');
    const b = await invoice('LOCAL-B', 300);
    const second = await db.customer.create({ data: { businessId, name: 'Agus' } });
    const otherCustomer = await invoice('OTHER-CUSTOMER', 600, { customerId: second.id });
    const other = await shop();
    const foreign = await invoice('PRIVATE', 600, { businessId: other.businessId, customerId: other.customerId });
    const row = await statement();
    const valid = [part(a, 200), part(b, 300)];
    const input = { expectedVersion: row.version, allocations: valid };
    for (const role of ['staff', 'admin'] as const) {
      const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role, acceptedAt: issueDate,
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
      const token = jwt.sign({ sub: member.userId, membershipId: member.id, businessId, sessionVersion: 0, type: 'access' });
      expect((await candidates(row, '', token)).status).toBe(403);
      expect((await post(row, input, true, token)).status).toBe(403);
    }
    expect((await candidates(row, '', other.owner)).status).toBe(404);
    expect((await post(row, input, true, other.owner)).status).toBe(404);
    expect((await candidates(row, '?q=PRIVATE')).body.data).toEqual([]);
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ invoiceId: String(i), amount: i === 20 ? 100 : 20 }));
    for (const allocations of [
      [], [part(a, 500)], tooMany, [part(a, 200), part(a, 300)], [part(a, 0), part(b, 500)],
      [part(a, 501), part(b, -1)], [part(a, 250.5), part(b, 249.5)], [part(a, 200), part(b, 299)],
      [part(a, 201), part(b, 300)], [part(a, 199), part(b, 301)], [{ invoiceId: ' ', amount: 200 }, part(b, 300)],
      [part(a, 200), part(otherCustomer, 300)], [part(a, 200), part(foreign, 300)],
    ]) {
      expect([400, 404, 409]).toContain((await post(row, { ...input, allocations }, true)).status);
    }
    const outgoing = await statement('-500');
    expect([400, 409]).toContain((await post(outgoing, { ...input, expectedVersion: outgoing.version }, true)).status);
    expect([400, 409]).toContain((await post(row, input)).status);
    expect(await payments()).toEqual([]);
  });

  it('links an earlier installment across a WIB month without changing cash, the receipt or the remaining balance', async () => {
    const inv = await invoice('NEAR-ROW', 1000000, { status: 'partial' });
    const original = await db.payment.create({ data: {
      invoiceId: inv.id, amount: 500000, currencyCode: 'IDR', method: 'transfer', date: new Date(startWib.getTime() - 1),
    } });
    const row = await statement('500000');
    const path = base + '/' + row.id;
    const candidates = (await call(path + '/candidates')).body.data;
    expect(candidates).toMatchObject([
      { kind: 'payment', paymentDate: '2026-01-31', paymentId: original.id, remaining: 500000 },
      { kind: 'invoice', nearbyVersion: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    const confirm = (data: object) => call(path + '/confirm', 'POST', { invoiceId: inv.id, expectedVersion: row.version, ...data });
    expect((await confirm({})).status).toBe(409);
    expect((await confirm({ nearbyVersion: 'a'.repeat(64) })).status).toBe(409);
    expect((await confirm({ nearbyVersion: candidates[1].nearbyVersion, paymentId: original.id })).status).toBe(400);
    for (let i = 0; i < 2; i++) {
      expect((await confirm({ paymentId: original.id })).body.data).toMatchObject({
        status: 'matched', createdPayment: false, receiptPublicId: original.receiptPublicId, paymentDate: '2026-01-31',
      });
    }
    expect(await payments()).toEqual([original]);
    expect(await balance(inv)).toMatchObject({ status: 'partial', remaining: 500000 });
  });

  const openBank = (date: Date, currencyCode = 'IDR', shop = businessId) => db.openingBalance.create({ data: {
    businessId: shop, account: 'Bank', accountKey: 'bank', kind: 'bank', date, amount: 0, currencyCode,
    currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2,
  } });

  async function sourceAccounts() {
    const target = await openBank(issueDate);
    const source = await db.openingBalance.create({ data: { businessId, currencyCode: 'IDR', currencyMinorUnit: 0,
      account: 'Tabungan', accountKey: 'tabungan', kind: 'bank', amount: 0, date: issueDate } });
    const transfer = (date = startWib, backwards = false) => db.internalTransfer.create({ data: {
      businessId, date, currencyCode: 'IDR', amount: 500, fee: 10, requestId: randomUUID(), actorId: 'owner',
      sourceId: backwards ? target.id : source.id, targetId: backwards ? source.id : target.id, payloadHash: 'fixture',
    } });
    return { transfer, source };
  }

  it('checks the source of a deposit again at posting and binds consent to one invoice and transfer revision', async () => {
    const a = await invoice('AMB-A'), b = await invoice('AMB-B');
    const { transfer } = await sourceAccounts();
    const row = await statement(), path = base + '/' + row.id;
    const read = async () => (await call(path + '/candidates?q=AMB-A')).body.data[0];
    const confirm = (invoiceId: string, sourceVersion?: string) => call(path + '/confirm', 'POST', {
      invoiceId, sourceVersion, expectedVersion: row.version,
    });
    await transfer(new Date('2026-01-28T16:59:59.999Z')); // four days back
    await transfer(startWib, true);
    const cancelled = await transfer();
    await db.internalTransfer.update({ where: { id: cancelled.id }, data: { cancelledAt: startWib } });
    const paired = await transfer();
    await db.bankStatementEntry.update({ where: { id: (await statement()).id },
      data: { recordKind: 'internalIn', recordId: paired.id } });
    expect((await read()).sourceWarning).toBeUndefined();
    const active = await transfer(new Date('2026-01-28T17:00:00Z'));
    expect((await confirm(a.id)).status).toBe(409);
    const warning = (await read()).sourceWarning;
    expect(warning).toMatchObject({ records: [{ kind: 'internalIn', label: expect.stringContaining('Tabungan'), date: '2026-01-29' }] });
    expect((await confirm(b.id, warning.version)).status).toBe(409);
    await db.internalTransfer.update({ where: { id: active.id }, data: { revision: 1, fee: 20 } });
    expect((await confirm(a.id, warning.version)).status).toBe(409);
    expect(await payments()).toEqual([]);
    const reviewed = (await read()).sourceWarning.version;
    const saved = (await confirm(a.id, reviewed)).body.data;
    expect(saved).toMatchObject({ status: 'matched', createdPayment: true });
    expect((await confirm(a.id, reviewed)).body.data).toEqual(saved);
    expect((await confirm(a.id, warning.version)).status).toBe(409);
    expect(await payments()).toHaveLength(1);
  });

  it('checks the source of a deposit for splits, including unpaired debits at a different bank', async () => {
    const a = await invoice('SPLIT-1'), b = await invoice('SPLIT-2');
    const { source } = await sourceAccounts();
    const row = await statement();
    const input = await review(row, [part(a, 250), part(b, 250)]);
    const debit = await db.bankStatementEntry.create({ data: { businessId, currencyCode: 'IDR', currencyMinorUnit: 2,
      account: source.account, accountKey: source.accountKey, date: new Date('2026-02-04T16:59:59.999Z'),
      amount: 50000, direction: 'outgoing', reference: 'OUT', description: 'Transfer' } });
    expect((await post(row, input)).status).toBe(409);
    const check = (await post(row, input, true)).body.data;
    expect(check.sourceWarning.records).toMatchObject([{ kind: 'internalIn', date: '2026-02-04' }]);
    const saveSplit = { ...input, reviewVersion: check.reviewVersion };
    expect((await post(row, saveSplit)).status).toBe(409);
    const approved = { ...saveSplit, sourceVersion: check.sourceWarning.version };
    await db.bankStatementEntry.update({ where: { id: debit.id }, data: { amount: 50001 } });
    expect((await post(row, approved)).status).toBe(409);
    expect((await post(row, input, true)).body.data.sourceWarning).toBeUndefined();
    await db.bankStatementEntry.update({ where: { id: debit.id }, data: { amount: 50000 } });
    const matched = await save(row, approved);
    expect(await save(row, approved)).toEqual(matched);
    expect(await payments()).toHaveLength(2);
    await save(matched, await review(matched, [], 'Kembalikan mutasi'));
    expect(await payments()).toHaveLength(0);
  });

  it('warns about a possible bank fee on an unpaired debit and never books the difference', async () => {
    const { source } = await sourceAccounts();
    const inv = await invoice('NET', 1000000);
    const row = await statement('1000000'), path = base + '/' + row.id;
    const read = async () => (await call(path + '/candidates?q=NET')).body.data[0].sourceWarning;
    const confirm = (sourceVersion?: string) => call(path + '/confirm', 'POST', {
      invoiceId: inv.id, expectedVersion: row.version, sourceVersion,
    });
    const debit = await db.bankStatementEntry.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 2, account: source.account, accountKey: source.accountKey,
      date: new Date('2026-01-29T03:00:00Z'), amount: 100250000, direction: 'outgoing', reference: 'NET-OUT',
      description: 'Transfer',
    } });
    const change = (amount: number) => db.bankStatementEntry.update({ where: { id: debit.id }, data: { amount } });
    const initial = await read();
    expect(initial).toMatchObject({ records: [{ kind: 'internalIn', date: '2026-01-29',
      possibleFee: { amount: 2500, debit: 1002500, currencyMinorUnit: 0 } }] });
    expect((await confirm()).status).toBe(409);
    await change(99999900); // smaller than the incoming amount
    expect(await read()).toBeUndefined();
    await change(110000100); // more than 10%
    expect(await read()).toBeUndefined();
    await change(110000000); // an exact 10% remains eligible
    const next = await read();
    expect(next.records[0].possibleFee.amount).toBe(100000);
    expect((await confirm(initial.version)).status).toBe(409);
    expect(await payments()).toEqual([]);
    expect((await confirm(next.version)).body.data).toMatchObject({ status: 'matched', createdPayment: true });
    expect(await payments()).toMatchObject([{ amount: 1000000n }]);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(0);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await db.bankStatementEntry.findUnique({ where: { id: debit.id } })).toMatchObject({ recordId: null });
  });

  it('checks the source of a deposit on a move, leaving linked receipts and the original payment untouched until confirmed', async () => {
    const from = await invoice('MOVE-1'), to = await invoice('MOVE-2');
    const { transfer } = await sourceAccounts();
    const row = await statement(), path = base + '/' + row.id;
    const saved = (await call(path + '/confirm', 'POST', { invoiceId: from.id })).body.data;
    await transfer();
    const move = { mode: 'move', invoiceId: to.id, expectedVersion: saved.version };
    const check = (await call(path + '/correction/preview', 'POST', move)).body.data;
    const send = (sourceVersion?: string) => call(path + '/correction', 'POST', { ...move,
      reviewVersion: check.reviewVersion, reason: 'Penerimaan terpisah', sourceVersion });
    expect((await send()).status).toBe(409);
    expect(await payments()).toMatchObject([{ invoiceId: from.id, receiptPublicId: saved.receiptPublicId }]);
    expect((await send(check.sourceWarning.version)).status).toBe(201);
    expect((await send(check.sourceWarning.version)).status).toBe(201);
    expect(await payments()).toMatchObject([{ invoiceId: to.id }]);
    const payment = await db.payment.create({ data: {
      invoiceId: from.id, amount: 500, currencyCode: 'IDR', method: 'transfer', date: startWib,
    } });
    const other = base + '/' + (await statement()).id;
    const existing = (await call(other + '/candidates')).body.data[0];
    expect(existing.paymentId).toBe(payment.id);
    expect(existing.sourceWarning).toBeUndefined();
    expect((await call(other + '/confirm', 'POST', { invoiceId: from.id, paymentId: payment.id })).status).toBe(201);
    expect(await payments()).toHaveLength(2);
  });

  it('attributes a January payment linked in February without including February statement amounts or precision', async () => {
    const inv = await invoice('BOOK-JAN', 500, { status: 'paid' });
    const date = new Date('2026-01-29T16:59:59.999Z');
    // The last second of Jan 29 WIB is three calendar days before Feb 1.
    const payment = await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date,
    } });
    const row = await statement();
    await db.bankStatementEntry.update({ where: { id: row.id }, data: { amount: 50000, currencyMinorUnit: 2 } });
    const bank = await openBank(new Date('2026-01-29'));
    await openBank(startWib, 'USD');
    await openBank(startWib, 'IDR', (await shop()).businessId);
    const matched = await call(base + '/' + row.id + '/confirm', 'POST', { invoiceId: inv.id, paymentId: payment.id });
    expect(matched.status).toBe(201);
    const book = (end: Date) => cashBook(db, businessId,
      { currencyCode: 'IDR', currencyMinorUnit: 0, catalogMinorUnit: 0, assets: { cash: 500 } }, end);
    expect(await book(startWib)).toMatchObject({ currencyMinorUnit: 0, difference: 0, unassigned: { entries: [] },
      accounts: [{ id: bank.id, statement: { count: 0, balance: 0 }, book: { balance: 500, entries: [
        { id: payment.id, date: '2026-01-29', linked: true, assignable: false, correctable: false },
      ] } }],
    });
    expect(await book(new Date('2026-02-01T17:00:00Z'))).toMatchObject({ currencyMinorUnit: 2, difference: 0,
      accounts: [{ id: bank.id, statement: { count: 1, balance: 50000 }, book: { balance: 50000 } }],
    });
  });

  it('keeps pre-opening receipts visible, rejects links and allows a reviewed separate payment on opening day', async () => {
    const inv = await invoice('TOO-EARLY', 1000, { status: 'partial' });
    const original = await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date: new Date(startWib.getTime() - 1),
    } });
    await openBank(startWib);
    const row = await statement(), path = base + '/' + row.id;
    const candidates = (await call(path + '/candidates')).body.data;
    expect(candidates).toMatchObject([
      { kind: 'payment', paymentId: original.id, beforeOpening: true }, { kind: 'invoice', nearbyVersion: expect.any(String) },
    ]);
    expect(candidates[1].beforeOpening).toBeUndefined();
    const confirm = (data: object) => call(path + '/confirm', 'POST', { expectedVersion: row.version, invoiceId: inv.id, ...data });
    expect(await confirm({ paymentId: original.id })).toMatchObject({ status: 409,
      body: { message: 'Tanggal transaksi mendahului saldo awal rekening.' } });
    expect((await confirm({})).status).toBe(409);
    expect(await payments()).toEqual([original]);
    expect((await confirm({ nearbyVersion: candidates[1].nearbyVersion })).body.data).toMatchObject({
      createdPayment: true, paymentDate: day,
    });
    expect(await payments()).toHaveLength(2);
  });

  it('rechecks the statement date and receipt date when the bank was added after import', async () => {
    const inv = await invoice('BEFORE-BANK', 500, { status: 'paid' });
    const payment = await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date: new Date('2026-02-02'),
    } });
    const target = await invoice('OTHER', 1000);
    const row = await statement(), path = base + '/' + row.id;
    await openBank(new Date('2026-02-02'));
    expect((await call(path + '/candidates')).body.data).toMatchObject([
      { kind: 'payment', beforeOpening: true }, { kind: 'invoice', beforeOpening: true },
    ]);
    for (const choice of [{ invoiceId: inv.id, paymentId: payment.id }, { invoiceId: target.id }]) {
      expect((await call(path + '/confirm', 'POST', choice)).status).toBe(409);
    }
    expect(await payments()).toEqual([payment]);
  });

  it('requires a fresh review for a different transfer and replays the explicit confirmation once', async () => {
    const inv = await invoice('NEAR-DIFFERENT', 1000, { status: 'partial' });
    const existing = await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date: new Date('2026-02-02'),
    } });
    const row = await statement(), path = base + '/' + row.id;
    const read = async () => (await call(path + '/candidates')).body.data;
    const choice = (await read())[1];
    expect(choice).toMatchObject({ kind: 'invoice', nearbyVersion: expect.any(String) });
    const confirm = (nearbyVersion: string) => call(path + '/confirm', 'POST', {
      invoiceId: inv.id, expectedVersion: row.version, nearbyVersion,
    });
    await db.payment.update({ where: { id: existing.id }, data: { date: new Date('2026-02-03') } });
    expect((await confirm(choice.nearbyVersion)).status).toBe(409);
    const refreshed = (await read())[1];
    expect(refreshed.nearbyVersion).not.toBe(choice.nearbyVersion);
    const saved = (await confirm(refreshed.nearbyVersion)).body.data;
    expect(saved).toMatchObject({ status: 'matched', createdPayment: true });
    expect((await confirm(refreshed.nearbyVersion)).body.data).toEqual(saved);
    expect((await confirm(choice.nearbyVersion)).status).toBe(409);
    expect(await payments()).toHaveLength(2);
    expect(await balance(inv)).toMatchObject({ status: 'paid', remaining: 0 });
  });

  it('keeps excess approval separate from a cross-date duplicate warning', async () => {
    const inv = await invoice('NEAR-CREDIT', 900, { status: 'partial' });
    await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date: new Date('2026-01-31'),
    } });
    const row = await statement(), path = base + '/' + row.id;
    const matches = (await call(path + '/candidates')).body.data;
    expect(matches).toMatchObject([{ kind: 'payment' }]);
    const offered = (await call(path + '/candidates?includeExcess=true')).body.data[1];
    expect(offered).toMatchObject({ kind: 'invoice', excess: 100, nearbyVersion: expect.any(String), reviewVersion: expect.any(String) });
    const input = { invoiceId: inv.id, expectedVersion: row.version, saveExcess: true, expectedRemaining: 400,
      reviewVersion: offered.reviewVersion };
    expect((await call(path + '/confirm', 'POST', input)).status).toBe(409);
    const checked = { ...input, nearbyVersion: offered.nearbyVersion };
    expect((await call(path + '/confirm', 'POST', checked)).body.data.createdPayment).toBe(true);
    expect((await call(path + '/confirm', 'POST', checked)).status).toBe(201);
    expect(await payments()).toHaveLength(2);
    expect(await balance(inv)).toMatchObject({ remaining: 0, overpaid: 100 });
  });

  it('blocks duplicate payments through a split or a correction without an explicit cross-date review', async () => {
    const from = await invoice('NEAR-FROM', 500);
    const to = await invoice('NEAR-TO', 1000, { status: 'partial' });
    const existing = await db.payment.create({ data: {
      invoiceId: to.id, currencyCode: 'IDR', amount: 500, method: 'transfer', date: new Date('2026-02-04'),
    } });
    // Neither allocating the full deposit again nor repeating just one
    // installment as part of a larger split should bypass the warning.
    for (const portion of [250, 500]) {
      const split = await statement(String(250 + portion));
      const lines = [part(from, 250), part(to, portion)];
      expect((await post(split, { expectedVersion: split.version, allocations: lines }, true)).status).toBe(409);
    }
    const row = await statement(), path = base + '/' + row.id;
    const matched = (await call(path + '/confirm', 'POST', { invoiceId: from.id })).body.data;
    const move = { mode: 'move', invoiceId: to.id, expectedVersion: matched.version };
    const preview = (body: object) => call(path + '/correction/preview', 'POST', body);
    expect((await preview(move)).status).toBe(409);
    const choice = (await call(path + '/candidates?correction=move')).body.data[1];
    const approved = { ...move, nearbyVersion: choice.nearbyVersion };
    const checked = (await preview(approved)).body.data;
    expect(checked.target.receiptEffect).toBe('create');
    const commit = { ...approved, reason: 'Transfer terpisah', reviewVersion: checked.reviewVersion };
    expect((await call(path + '/correction', 'POST', { ...commit, nearbyVersion: undefined })).status).toBe(409);
    await db.payment.update({ where: { id: existing.id }, data: { date: new Date('2026-02-03') } });
    expect((await call(path + '/correction', 'POST', commit)).status).toBe(409);
    const link = { ...move, paymentId: existing.id };
    const result = (await preview(link)).body.data;
    const saved = await call(path + '/correction', 'POST', { ...link, reason: 'Salah faktur', reviewVersion: result.reviewVersion });
    expect(saved.body.data).toMatchObject({ createdPayment: false, receiptPublicId: existing.receiptPublicId });
    expect(await payments()).toHaveLength(1);
    expect(await balance(from)).toMatchObject({ remaining: 500 });
    expect(await balance(to)).toMatchObject({ remaining: 500 });
  });

  it('accepts a split alongside an equal manual payment to a different account, but not the same account', async () => {
    const a = await invoice('SPLIT-A', 500), b = await invoice('SPLIT-B', 250);
    const row = await statement();
    const bank = (account: string) => db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account, accountKey: account.toLowerCase(),
      kind: 'bank', amount: 0, date: startWib,
    } });
    const same = await bank('Bank'), other = await bank('Bank Dua');
    const paid = await db.payment.create({ data: { invoiceId: a.id, amount: 250, currencyCode: 'IDR', date: startWib,
      method: 'transfer', cashAccountId: same.id } });
    const lines = [part(a, 250), part(b, 250)];
    expect((await post(row, { expectedVersion: row.version, allocations: lines }, true)).status).toBe(409);
    await db.payment.update({ where: { id: paid.id }, data: { cashAccountId: other.id } });
    const input = await review(row, lines);
    await save(row, input);
    await save(row, input);
    expect(await payments()).toHaveLength(3);
    expect((await payments()).find(p => p.id === paid.id)).toMatchObject({ cashAccountId: other.id });
  });

  it('rechecks manual transfers and changed balances before posting a split', async () => {
    const a = await invoice('CURRENT-A');
    const b = await invoice('CURRENT-B');
    const row = await statement();
    const lines = [part(a, 250), part(b, 250)];
    const prior = await review(row, lines);
    const saved = await db.payment.create({ data: {
      invoiceId: b.id, currencyCode: 'IDR', amount: 1n, method: 'cash', date: startWib,
    } });
    expect((await post(row, prior)).status).toBe(409);
    expect(await payments()).toEqual([saved]);
    const refreshed = await review(row, lines);
    await db.payment.create({ data: {
      invoiceId: b.id, currencyCode: 'IDR', amount: 250n, method: 'transfer', date: startWib,
    } });
    expect((await post(row, refreshed)).status).toBe(409);
    expect((await post(row, { expectedVersion: row.version, allocations: lines }, true)).status).toBe(409);
    expect(await payments()).toHaveLength(2);
    expect((await call(base + '/' + row.id + '/history')).body.meta.total).toBe(0);
  });

  it('rejects bools and non-numeric JSON before implicit conversion can turn them into money', async () => {
    const a = await invoice('STRICT-A');
    const b = await invoice('STRICT-B');
    const row = await statement();
    for (const amount of [true, '1', ['1']]) {
      const input = { expectedVersion: row.version, allocations: [{ invoiceId: a.id, amount }, part(b, 499)] };
      expect((await post(row, input, true)).status).toBe(400);
    }
  });

  it('invalidates split and single-payment choices when a verified gateway hold appears during review', async () => {
    const a = await invoice('HOLD-A');
    const b = await invoice('HOLD-B');
    const c = await invoice('HOLD-C');
    const d = await invoice('HOLD-D');
    const existing = await statement('400');
    const original = await save(existing, await review(existing, [part(c, 200), part(d, 200)]));
    const corrected = await review(original, [part(c, 200), part(b, 200)], 'Pindahkan sebagian');
    const recorded = await payments();
    const row = await statement();
    const lines = [part(a, 300), part(b, 200)];
    const commit = await review(row, lines);
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    const externalId = randomUUID();
    await db.paymentLink.create({ data: {
      invoiceId: b.id, configId: config.id, externalId, amount: b.total, status: 'PAID',
      paidAt: startWib, expiresAt: startWib, paymentUrl: 'https://example.test/paid',
      pendingPayment: { create: { externalId, amount: b.total, paidAt: startWib, isSandbox: true } },
    } });
    expect((await post(original, corrected)).status).toBe(409);
    expect((await post(row, commit)).status).toBe(409);
    expect((await candidates(row, '?q=HOLD-B')).body.meta.total).toBe(0);
    expect((await call(base + '/' + row.id + '/candidates?q=HOLD-B')).body.data).toEqual([]);
    expect((await call(base + '/' + row.id + '/confirm', 'POST', { invoiceId: b.id })).status).toBe(409);
    expect(await payments()).toEqual(recorded);
    expect((await call(base + '/' + existing.id + '/history')).body.meta.total).toBe(1);
    expect(await balance(b)).toMatchObject({ pendingPosting: true, paymentLinkId: null, receipts: [] });
    for (const format of ['csv', 'pdf']) {
      const download = await fetch(origin + '/invoices/' + b.id + '/' + format, {
        headers: { Authorization: 'Bearer ' + owner },
      });
      expect(download.status).toBe(409);
      expect((await download.json()).message).toContain('Midtrans');
    }
    const closing = (await call('/reports/monthly-close?month=2026-02')).body.data;
    expect(closing).toMatchObject({ canClose: false, pendingGatewayCount: 1, unmatchedCount: 1 });
  });

  it('keeps issued VAT stable and counts only the latest split in the closing cash flow', async () => {
    const a = await invoice('PPN-A', 110);
    const b = await invoice('PPN-B', 550);
    for (const [record, tax] of [[a, 10n], [b, 50n]] as const) {
      await db.invoice.update({ where: { id: record.id }, data: {
        taxEnabled: true, taxRateBps: 1000, subtotal: record.total - tax, taxAmount: tax,
      } });
    }
    const row = await statement();
    const vat = async () => (await call('/tax/summary?from=2026-01-01&to=2026-01-31')).body.data;
    const period = async () => (await call('/reports/monthly-close?month=2026-02')).body.data;
    const original = await vat();
    expect(original.summary).toMatchObject({ totalInvoices: 2, ppnOutputTotal: 60 });
    expect(await period()).toMatchObject({ unmatchedCount: 1, reports: [{ cashFlow: { netCashFlow: 0 } }] });
    const first = await save(row, await review(row, [part(a, 110), part(b, 390)]));
    const closeBefore = await period();
    expect(closeBefore).toMatchObject({ unmatchedCount: 0, reports: [{ cashFlow: { netCashFlow: 500 },
      ledger: { summary: { totalCredit: 500, transactionCount: 2 } } }] });
    const second = await save(first, await review(first, [part(a, 55), part(b, 445)], 'Pindahkan sebagian'));
    expect(await vat()).toEqual(original);
    const after = await period();
    expect(after.version).not.toEqual(closeBefore.version);
    expect(after).toMatchObject({ unmatchedCount: 0, reports: [{ cashFlow: { netCashFlow: 500 },
      ledger: { summary: { totalCredit: 500, transactionCount: 2 } } }] });
    await save(second, await review(second, [], 'Periksa rekening'));
    expect(await vat()).toEqual(original);
    expect(await period()).toMatchObject({ unmatchedCount: 1, reports: [{ cashFlow: { netCashFlow: 0 } }] });
  });

  it('commits just one competing preview and never reuses its receipts as unrelated bank transfers', async () => {
    const a = await invoice('RACE-A', 100);
    const b = await invoice('RACE-B', 400);
    const c = await invoice('RACE-C', 400);
    const row = await statement();
    const left = await review(row, [part(a, 100), part(b, 400)]);
    const right = await review(row, [part(a, 100), part(c, 400)]);
    const attempts = await Promise.all([post(row, left), post(row, right)]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    const committed = attempts.find(r => r.status === 201)!.body.data;
    const selected = allocation(committed, a);
    const receiptRow = await db.payment.findUniqueOrThrow({ where: { receiptPublicId: selected.receiptPublicId } });
    const another = await statement('100');
    expect((await call(base + '/' + another.id + '/candidates?q=RACE-A')).body.data).toEqual([]);
    expect((await call(base + '/' + another.id + '/confirm', 'POST', {
      invoiceId: a.id, paymentId: receiptRow.id,
    })).status).toBe(409);
    await db.payment.update({ where: { id: receiptRow.id }, data: { accessRevokedAt: new Date() } });
    const current = (await call(base)).body.data.find((r: Row) => r.id === row.id);
    expect(allocation(current, a)).toMatchObject({ receiptNumber: selected.receiptNumber, receiptPublicId: null });
    expect(await payments()).toHaveLength(2);
    expect((await call(base + '/' + row.id + '/history')).body.meta.total).toBe(1);
  });

  it('blocks stale preview commits and cancellations after month close without blocking an exact replay', async () => {
    const a = await invoice('LOCK-A');
    const b = await invoice('LOCK-B');
    const row = await statement();
    const original = await review(row, [part(a, 100), part(b, 400)]);
    const matched = await save(row, original);
    const undo = await review(matched, [], 'Periksa lagi');
    const fresh = await statement('200');
    const request = await review(fresh, [part(a, 110), part(b, 90)]);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-02' } });
    expect((await post(fresh, request)).status).toBe(409);
    expect((await post(fresh, { expectedVersion: fresh.version, allocations: request.allocations }, true)).status).toBe(409);
    expect((await post(matched, undo)).status).toBe(409);
    expect(await save(row, original)).toEqual(matched);
    expect(await payments()).toHaveLength(2);
  });
});
