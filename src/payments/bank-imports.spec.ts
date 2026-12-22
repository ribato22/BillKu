import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { cashBook } from '../reports/cash-book';
import { PaymentsModule } from './payments.module';

describe('reviewing bank imports over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  const day = '2025-02-01';
  const start = new Date('2025-01-31T17:00:00.000Z');
  const csv = 'date,reference,description,amount,currency\n2025-02-01,REF1,Kas,100000,IDR';
  const reason = 'Rekening pada laporan bank salah';
  const history = '/imports?page=1&pageSize=10';
  const cancel = { action: 'cancel', revision: 0 };
  const first = 'BCA Usaha', second = 'BRI';
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  let businessId: string, owner: string, sourceId: string, targetId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-bank-imports-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, PaymentsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl() + '/bank-reconciliation';
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const business = await db.business.create({ data: {
      name: 'Warung', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } },
    } });
    return { businessId: business.id, owner: jwt.sign({
      sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access',
    }) };
  }
  async function account(name: string, kind = 'bank', currencyCode = 'IDR', date = start, tenant = businessId) {
    const item = await db.openingBalance.create({ data: {
      businessId: tenant, account: name, accountKey: name.toLowerCase(), date, amount: 0, kind,
      currencyCode, currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2,
    } });
    return item.id;
  }
  beforeEach(async () => {
    ({ businessId, owner } = await shop());
    sourceId = await account(first);
    targetId = await account(second);
  });

  async function call(path: string, data?: object, token = owner) {
    const response = await fetch(origin + path, { method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
    return { status: response.status, body: await response.json() };
  }
  async function request(path: string, body?: object) {
    const result = await call(path, body);
    expect(result.status).toBe(body ? 201 : 200);
    return result.body.data;
  }
  async function reject(path: string, body: object, token = owner) {
    expect([400, 404, 409]).toContain((await call(path, body, token)).status);
  }
  const source = () => ({ account: first, accountId: sourceId, csv });

  async function debit(changes: Partial<{ account: string; accountKey: string; businessId: string;
    currencyCode: string; currencyMinorUnit: number; amount: number; direction: string }> = {}) {
    const row = await db.bankStatementEntry.create({ data: { businessId, account: first, accountKey: first.toLowerCase(),
      date: start, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Biaya admin', amount: 6500,
      reference: 'MONTHLY', direction: 'outgoing', ...changes } });
    const [entry] = await request('?q=monthly');
    const input = { categoryType: 'operational', description: ' Biaya admin ', expectedVersion: entry.version };
    const path = '/' + row.id + '/expense';
    const check = async () => {
      const info = await request(path + '/preview', input);
      return { info, confirm: { ...input, requestId: randomUUID(), reviewVersion: info.reviewVersion } };
    };
    return { id: row.id, path, input, check };
  }

  it('checks an interrupted expense, unlink and relink without creating a second expense or overwriting a later match', async () => {
    const { id, path, check } = await debit();
    const { confirm } = await check();
    const status = async (operation: string, body: object) => {
      const response = await call('/' + id + '/' + operation + '/status', body);
      expect(response.status).toBe(200);
      return response.body.data;
    };
    expect(await status('expense', confirm)).toEqual({ status: 'missing' });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    const saved = await request(path, confirm);
    expect(await status('expense', confirm)).toEqual({ status: 'saved' });
    expect(await status('expense', { ...confirm, requestId: randomUUID() })).toEqual({ status: 'changed' });
    const undo = { expectedVersion: saved.version, reason };
    expect(await status('unlink-record', undo)).toEqual({ status: 'missing' });
    expect((await request('?q=monthly'))[0].status).toBe('matched');
    const detached = await request('/' + id + '/unlink-record', undo);
    expect(await status('unlink-record', undo)).toEqual({ status: 'saved' });
    expect(await status('unlink-record', { ...undo, reason: 'Other' })).toEqual({ status: 'changed' });
    const link = { expectedVersion: detached.version, kind: 'expense', id: saved.recordId };
    expect(await status('record', link)).toEqual({ status: 'missing' });
    await request('/' + id + '/record', link);
    expect(await status('record', link)).toEqual({ status: 'saved' });
    expect(await status('expense', confirm)).toEqual({ status: 'changed' });
    expect(await status('unlink-record', undo)).toEqual({ status: 'changed' });
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
    expect(await db.auditLog.count({ where: { businessId, resourceId: id, resource: 'bank-reconciliation' } })).toBe(3);
  });

  async function invoiceMatch() {
    const { id } = await debit({ direction: 'incoming' });
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    const invoice = (invoiceNumber: string) => db.invoice.create({ data: {
      invoiceNumber, publicId: randomUUID(), businessId, customerId: customer.id, status: 'sent',
      issueDate: start, dueDate: start, subtotal: 6500, total: 6500, currencyCode: 'IDR', currencyMinorUnit: 0,
    } });
    const a = await invoice('A'), b = await invoice('B');
    const entry = (await request('?q=monthly'))[0];
    const path = '/' + id;
    const body = { expectedVersion: entry.version, invoiceId: a.id };
    return { a, b, path, body };
  }

  it('stops an unsaved move when the original invoice acquires a pending gateway payment', async () => {
    const { a, b, path, body } = await invoiceMatch();
    const match = await request(path + '/confirm', body);
    const move = { expectedVersion: match.version, invoiceId: b.id, mode: 'move' };
    const { reviewVersion } = await request(path + '/correction/preview', move);
    const correction = { ...move, reason, reviewVersion };
    const check = async () => (await call(path + '/correction/status', correction)).body.data.status;
    expect(await check()).toBe('missing');
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    const hold = async () => {
      const externalId = randomUUID();
      return db.paymentLink.create({ data: {
        invoiceId: a.id, configId: config.id, externalId, amount: a.total, status: 'PAID',
        paidAt: start, expiresAt: start, paymentUrl: 'https://example.test/paid',
        pendingPayment: { create: { externalId, amount: a.total, paidAt: start, isSandbox: true } },
      } });
    };
    const link = await hold();
    expect(await check()).toBe('changed');
    expect((await call(path + '/correction/preview', move)).status).toBe(409);
    expect((await call(path + '/correction', correction)).status).toBe(409);
    expect((await call(path + '/confirm/status', body)).body.data.status).toBe('saved');
    expect(await db.payment.count({ where: { invoiceId: a.id } })).toBe(1);
    expect(await db.payment.count({ where: { invoiceId: b.id } })).toBe(0);
    expect(await db.cancelledPayment.count({ where: { invoiceId: a.id } })).toBe(0);
    await db.pendingGatewayPayment.update({ where: { linkId: link.id }, data: { processedAt: start } });
    expect(await check()).toBe('missing');
    await request(path + '/correction', correction);
    await hold();
    expect(await check()).toBe('saved');
  });

  it('proves only the latest invoice match or correction and never posts payments during a status check', async () => {
    const { a, b, path, body } = await invoiceMatch();
    const status = async () => (await call(path + '/confirm/status', body)).body.data;
    expect(await status()).toEqual({ status: 'missing' });
    expect((await call(path + '/confirm/status', body, (await shop()).owner)).body.data).toEqual({ status: 'deleted' });
    expect((await call(path + '/confirm/status', body, '')).status).toBe(401);
    expect(await db.payment.count({ where: { invoice: { businessId } } })).toBe(0);
    const saved = await request(path + '/confirm', body);
    expect(await status()).toEqual({ status: 'saved' });
    expect((await call(path + '/confirm/status', { ...body, invoiceId: b.id })).body.data).toEqual({ status: 'changed' });
    const move = { expectedVersion: saved.version, invoiceId: b.id, mode: 'move' };
    const preview = await request(path + '/correction/preview', move);
    const correction = { ...move, reason, reviewVersion: preview.reviewVersion };
    const check = async () => (await call(path + '/correction/status', correction)).body.data;
    expect(await check()).toEqual({ status: 'missing' });
    expect(await db.payment.count({ where: { invoiceId: a.id } })).toBe(1);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect(await status()).toEqual({ status: 'saved' });
    expect(await check()).toEqual({ status: 'changed' });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
    await request(path + '/correction', correction);
    expect(await check()).toEqual({ status: 'saved' });
    expect(await status()).toEqual({ status: 'changed' });
    expect(await db.payment.count({ where: { invoiceId: b.id } })).toBe(1);
    expect(await db.cancelledPayment.count({ where: { invoiceId: a.id } })).toBe(1);
  });

  it('creates one expense from an outgoing entry, persists its bank, and replays only the original request', async () => {
    const { id, path, check } = await debit();
    const { info, confirm } = await check();
    expect(info).toMatchObject({ existingCount: 0, possibleDuplicate: false, accountRegistered: true });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    const result = await request(path, confirm);
    expect(result).toMatchObject({ id, recordKind: 'expense', status: 'matched', recordLabel: 'Biaya admin' });
    expect(await request(path, confirm)).toEqual(result);
    await reject(path, { ...confirm, requestId: randomUUID() });
    await reject(path, { ...confirm, categoryType: 'salary' });
    expect(await db.expense.findMany({ where: { businessId } })).toMatchObject([{ id: result.recordId,
      date: start, categoryType: 'operational', description: 'Biaya admin', amount: 6500n, cashAccountId: sourceId }]);
    const book = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0,
      catalogMinorUnit: 0, assets: { cash: -6500 } }, new Date('2025-02-04'));
    expect(book.difference).toBe(0);
    expect(book.accounts.find(a => a.id === sourceId)).toMatchObject({
      book: { balance: -6500 }, statement: { balance: -6500, unmatched: 0 } });
    expect(await db.auditLog.count({ where: { businessId, resource: 'expense', resourceId: result.recordId } })).toBe(1);
    await request('/' + id + '/unlink-record', { expectedVersion: result.version, reason });
    await reject(path, confirm);
    const [unlinked] = await request('?q=monthly');
    const review = { ...confirm, expectedVersion: unlinked.version, requestId: randomUUID() };
    const { requestId, reviewVersion, ...input } = review;
    const recheck = await request(path + '/preview', input);
    expect(recheck.existingCount).toBe(1);
    await reject(path, { ...input, requestId, reviewVersion: recheck.reviewVersion, acceptWarnings: true });
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
  });

  it('refuses a stale, foreign, or closed expense without posting partial records', async () => {
    const { path, check, input } = await debit();
    const { confirm } = await check();
    await reject(path, confirm, (await shop()).owner);
    await reject(path, { ...confirm, categoryType: 'other' });
    await reject(path, { ...confirm, amount: 1 });
    await reject(path + '/preview', { ...input, categoryType: 'not-valid' });
    await reject(path + '/preview', { ...input, description: '  ' });
    await close();
    await reject(path, confirm);
    await reject(path + '/preview', input);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect((await entries())[0].recordId).toBeNull();
  });

  it('requires a new preview after a possible duplicate or matching expense appears', async () => {
    const { path, check } = await debit();
    const { confirm } = await check();
    await db.bankStatementEntry.create({ data: { businessId, account: second, accountKey: 'bri', date: start, description: 'Bank',
      currencyCode: 'IDR', currencyMinorUnit: 0, amount: 6500, direction: 'outgoing', reference: 'MONTHLY' } });
    await reject(path, { ...confirm, acceptWarnings: true });
    const fresh = await check();
    expect(fresh.info.possibleDuplicate).toBe(true);
    await reject(path, fresh.confirm);
    await db.expense.create({ data: { businessId, date: start, description: 'Already recorded', currencyCode: 'IDR',
      amount: 6500, categoryType: 'operational' } });
    await reject(path, { ...fresh.confirm, acceptWarnings: true });
    expect((await check()).info.existingCount).toBe(1);
  });

  it.each([6500, 100000, 106500])('protects a transfer or its fee before pairing the outgoing amount %i', async amount => {
    const { path, input, check } = await debit({ amount });
    const { confirm } = await check();
    const transfer = await db.internalTransfer.create({ data: { businessId, sourceId, targetId, currencyCode: 'IDR',
      amount: 100000, fee: 6500, date: start, actorId: 'owner', requestId: randomUUID(), payloadHash: 'fixture' } });
    expect((await call(path, confirm)).status).toBe(409);
    expect((await call(path + '/preview', input)).body.message).toMatch(/transfer internal/);
    await db.internalTransfer.update({ where: { id: transfer.id }, data: { cancelledAt: new Date() } });
    expect((await check()).info.existingCount).toBe(0);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
  });

  it('keeps the source expense identifiable after unlinking and moving the bank import', async () => {
    const batch = await db.bankImport.create({ data: { businessId, account: first, accountId: sourceId } });
    const { id, path, check, input } = await debit();
    await db.bankStatementEntry.update({ where: { id }, data: { importId: batch.id } });
    const result = await request(path, (await check()).confirm);
    await request('/' + id + '/unlink-record', { expectedVersion: result.version, reason });
    const { body } = await review(batch.id, move());
    await request(changePath(batch.id), body);
    const [moved] = await request('?q=monthly');
    expect(moved.account).toBe(second);
    const response = await call(path + '/preview', { ...input, expectedVersion: moved.version });
    expect(response.status).toBe(409);
    expect(response.body.message).toMatch(/masih ada/);
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
  });

  it('converts older statement precision exactly and accepts a reviewed unregistered bank', async () => {
    const { path, check } = await debit({ currencyCode: 'USD', currencyMinorUnit: 3, amount: 12500 });
    const { info, confirm } = await check();
    expect(info.accountRegistered).toBe(false);
    await request(path, confirm);
    expect(await db.expense.findMany({ where: { businessId } })).toMatchObject([{ currencyCode: 'USD', amount: 1250n, cashAccountId: null }]);
    await close();
    expect(await request(path, confirm)).toMatchObject({ status: 'matched' });
  });

  it.each([{ direction: 'incoming' }, { currencyMinorUnit: 2, amount: 6501 }])('rejects invalid outgoing postings %j', async changes => {
    const { path, input } = await debit(changes);
    await reject(path + '/preview', input);
  });

  it('filters within WIB days, paginates and identifies duplicates even outside the selected account', async () => {
    const base = { businessId, account: first, accountKey: first.toLowerCase(), date: start, description: 'Admin Bank',
      reference: 'APR-1', currencyCode: 'IDR', currencyMinorUnit: 0, amount: 6500, direction: 'outgoing' };
    const outside = await shop();
    await db.bankStatementEntry.createMany({ data: [
      base,
      { ...base, account: second, accountKey: 'bri', amount: 650000, currencyMinorUnit: 2, description: 'Biaya' },
      { ...base, reference: 'APR-2', date: new Date(start.getTime() + 86399999), recordKind: 'expense', recordId: 'linked' },
      { ...base, reference: 'APR-2', account: second, accountKey: 'bri', direction: 'incoming' },
      { ...base, reference: 'APR-3', date: new Date(start.getTime() + 86400000) },
      { ...base, reference: 'APR-4', date: new Date(start.getTime() - 1) },
      { ...base, reference: 'APR-5', currencyCode: 'USD' },
      { ...base, reference: 'APR-2', account: second, accountKey: 'bri', businessId: outside.businessId },
    ] });
    const query = '?accountId=' + sourceId + '&from=' + day + '&to=' + day + '&amount=6500.00&direction=outgoing&q=admin';
    const res = await call(query + '&pageSize=1');
    expect(res.body.data[0].possibleDuplicate).toBeFalsy();
    expect(res.body).toMatchObject({ data: [{ reference: 'APR-2', date: day }],
      meta: { total: 2, unmatched: 1 } });
    for (const suffix of ['&page=2&pageSize=1', '&status=unmatched', '&duplicates=true']) {
      expect(await request(query + suffix)).toMatchObject([{ reference: 'APR-1', possibleDuplicate: true, date: day }]);
    }
    expect(await request('?duplicates=true&q=APR-1')).toHaveLength(2);
    expect(await request('?amount=65')).toEqual([]);
    expect((await call(query, undefined, outside.owner)).status).toBe(404);
    for (const invalid of ['from=2025-02-29', 'to=2025-01-01&from=2025-01-02', 'amount=2e3', 'amount=0',
      'direction=all', 'duplicates=yes', 'q=a&q=b']) expect((await call('?' + invalid)).status).toBe(400);
  });

  it('treats a decimal search as major units without rounding fractional amounts', async () => {
    await db.bankStatementEntry.create({ data: { businessId, account: first, accountKey: first.toLowerCase(),
      date: start, description: 'USD', reference: 'WIRE', amount: 1250, currencyCode: 'USD', currencyMinorUnit: 2 } });
    expect(await request('?q=wir&amount=12.5')).toMatchObject([{ reference: 'WIRE' }]);
    expect(await request('?amount=12.501')).toEqual([]);
  });
  const move = (accountId = targetId) => ({ action: 'move', accountId, revision: 0 });
  const previewPath = (id: string) => '/imports/' + id + '/preview';
  const changePath = (id: string) => '/imports/' + id + '/change';
  const entries = () => db.bankStatementEntry.findMany({ where: { businessId }, orderBy: { reference: 'asc' } });
  const close = () => db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
  async function prepare(input: object) {
    const preview = await request('/preview', input);
    expect(preview.reviewVersion).toEqual(expect.any(String));
    return { preview, body: { ...input, requestId: randomUUID(), reviewVersion: preview.reviewVersion } };
  }
  async function upload(input: object = source()) {
    const { body } = await prepare(input);
    const result = await request('/import', body);
    const [batch] = await request(history);
    return { id: batch.id as string, body, batch, result };
  }
  async function review(id: string, input: object) {
    const preview = await request(previewPath(id), input);
    expect(preview.reviewVersion).toEqual(expect.any(String));
    return { preview, body: { ...input, requestId: randomUUID(), reason, reviewVersion: preview.reviewVersion } };
  }
  async function statements() {
    const book = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0,
      catalogMinorUnit: 0, assets: { cash: 0 } }, new Date('2025-02-04'));
    expect(book).toMatchObject({ cash: 0, difference: 0 });
    return [sourceId, targetId].map(id => book.accounts.find(a => a.id === id)?.statement?.balance);
  }

  const importKey = ({ requestId, reviewVersion }: { requestId: string; reviewVersion: string }) =>
    ({ requestId, reviewVersion });
  async function check(path: string, data: object, token = owner) {
    const response = await fetch(origin + path + '/status', { method: 'POST', body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    return (await response.json()).data;
  }

  it('resolves an upload by review and request only, including duplicate-only imports and unprovable older audits', async () => {
    const { body } = await prepare(source());
    const key = importKey(body);
    expect(await check('/import', key)).toEqual({ status: 'missing' });
    expect((await call('/import/status', body)).status).toBe(400);
    expect((await call('/import/status', { requestId: key.requestId })).status).toBe(400);
    expect(await entries()).toEqual([]);
    const result = await request('/import', body);
    expect(await check('/import', { ...key, requestId: key.requestId.toUpperCase() })).toEqual({ status: 'saved', result });
    expect(await check('/import', key, (await shop()).owner)).toEqual({ status: 'missing' });
    expect(await check('/import', { ...key, reviewVersion: '0'.repeat(64) })).toEqual({ status: 'changed' });
    const repeated = await prepare(source());
    await request('/import', repeated.body);
    expect(await check('/import', importKey(repeated.body))).toEqual({ status: 'saved', result: { imported: 0, duplicates: 1 } });
    const id = 'import:' + businessId + ':' + key.requestId;
    const proof = await db.auditLog.findUniqueOrThrow({ where: { id } });
    const changes = JSON.parse(proof.changes!);
    expect(changes.reviewVersion).toBe(key.reviewVersion);
    delete changes.reviewVersion;
    await db.auditLog.update({ where: { id }, data: { changes: JSON.stringify(changes) } });
    expect(await check('/import', key)).toEqual({ status: 'changed' });
    expect(await entries()).toHaveLength(1);
    expect(await db.auditLog.count({ where: { businessId, resource: 'bank-import' } })).toBe(2);
  });

  it('proves only the current move or cancellation without replaying an older saved action', async () => {
    const { id, body } = await upload();
    const path = changePath(id);
    const transfer = (await review(id, move())).body;
    const stale = (await review(id, cancel)).body;
    expect(await check(path, transfer)).toEqual({ status: 'missing' });
    expect(await check(path, transfer, (await shop()).owner)).toEqual({ status: 'deleted' });
    expect(await check(changePath('unknown'), transfer)).toEqual({ status: 'deleted' });
    expect(await statements()).toEqual([100000, 0]);
    await request(path, transfer);
    expect(await check(path, transfer)).toEqual({ status: 'saved' });
    expect(await check(path, { ...transfer, reason: 'Lain' })).toEqual({ status: 'changed' });
    expect(await check(path, stale)).toEqual({ status: 'changed' });
    expect(await check('/import', importKey(body))).toEqual({ status: 'changed' });
    const removal = (await review(id, { ...cancel, revision: 1 })).body;
    expect(await check(path, removal)).toEqual({ status: 'missing' });
    expect(await statements()).toEqual([0, 100000]);
    await request(path, removal);
    await close();
    expect(await check(path, removal)).toEqual({ status: 'saved' });
    expect(await check(path, { ...removal, requestId: randomUUID() })).toEqual({ status: 'changed' });
    expect(await check(path, transfer)).toEqual({ status: 'changed' });
    expect(await check('/import', importKey(body))).toEqual({ status: 'changed' });
    expect(await entries()).toEqual([]);
    expect(await db.auditLog.count({ where: { businessId, resource: 'bank-import' } })).toBe(3);
  });

  it('offers only the owner’s bank accounts and enforces currency, identity and the effective WIB day', async () => {
    const other = await shop();
    const foreignId = await account(first, 'bank', 'IDR', start, other.businessId);
    const cash = await account('Laci', 'cash');
    const banks = await request('/accounts');
    await reject('/import', source());
    expect(banks).toHaveLength(2);
    expect(banks).toEqual(expect.arrayContaining([expect.objectContaining({
      id: sourceId, account: first, currencyCode: 'IDR', date: day,
    })]));
    for (const input of [{ accountId: foreignId }, { accountId: cash, account: 'Laci' }, { account: second },
      { csv: csv.replace(day, '2025-01-31') }, { csv: csv.replace('IDR', 'USD') }]) {
      await reject('/preview', { ...source(), ...input });
    }
    const { preview, body } = await prepare({ ...source(), account: ' bca  usaha ' });
    expect(preview).toMatchObject({ ready: 1, warnings: [] });
    expect(await entries()).toEqual([]);
    await reject('/import', { ...body, csv: csv.replace('100000', '100001') });
    await reject('/import', { ...body, accountId: targetId, account: second });
    expect(await request('/import', body)).toMatchObject({ imported: 1, duplicates: 0 });
    expect(await entries()).toMatchObject([{ accountKey: 'bca usaha', reference: 'REF1' }]);
    expect(await request(history)).toMatchObject([{ account: first, accountId: sourceId, legacy: false, revision: 0,
      hasHistory: expect.any(Boolean), blocked: null, cancelledAt: null, changes: [] }]);
    expect((await call(history, undefined, other.owner)).body.data).toEqual([]);
  });

  it('resolves older CSV requests by registered name and currency and validates the opening date', async () => {
    await reject('/import', { account: first, csv: csv.replace(day, '2025-01-31') });
    await request('/import', { account: first.toUpperCase(), csv });
    expect(await request(history)).toMatchObject([{ accountId: sourceId, account: first }]);
  });

  it('protects old entries, skips same-account duplicates, and rechecks cross-account warnings before committing', async () => {
    const target = { account: second, accountId: targetId, csv };
    const stale = await prepare(target);
    const id = randomUUID();
    await db.bankImport.create({ data: { id, businessId, account: first, accountId: sourceId,
      entries: { create: { id, businessId, account: first, accountKey: 'bca usaha', reference: 'REF1', date: new Date(day),
        amount: 100000, description: 'Kas', currencyCode: 'IDR', currencyMinorUnit: 0 } } } });
    expect(await request(history)).toMatchObject([{ id, legacy: true, accountId: sourceId }]);
    expect(await request('/preview', source())).toMatchObject({ ready: 0, duplicates: 1 });
    await reject('/import', { ...stale.body, acceptWarnings: true });
    const { preview, body } = await prepare(target);
    expect(preview).toMatchObject({ ready: 1, warnings: [{ account: first, reference: 'REF1' }] });
    await reject('/import', body);
    await reject('/import', { ...body, acceptWarnings: 'true' });
    expect(await entries()).toHaveLength(1);
    const accepted = { ...body, acceptWarnings: true };
    expect(await request('/import', accepted)).toMatchObject({ imported: 1 });
    expect(await request('/import', accepted)).toMatchObject({ imported: 1 });
    expect(await entries()).toHaveLength(2);
    await reject(previewPath(id), move());
    const list = await call('/imports?page=1&pageSize=1');
    expect(list.body.meta).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(list.body.data).toHaveLength(1);
    const third = await account('Mandiri');
    const movement = await review(id, move(third));
    expect(movement.preview.warnings).toMatchObject([{ account: second, reference: 'REF1' }]);
    await reject(changePath(id), movement.body);
    await request(changePath(id), { ...movement.body, acceptWarnings: true });
    expect(await db.payment.count({ where: { invoice: { businessId } } })).toBe(0);
  });

  it('preserves reconciliation history and rejects any prior preview even after a match is unlinked', async () => {
    const { id } = await upload();
    const stale = await review(id, move());
    const [{ id: entryId }] = await entries();
    const path = '/' + entryId;
    const customer = await db.customer.create({ data: { businessId, name: 'Lia' } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: 'INV-HIS',
      publicId: randomUUID(), issueDate: start, dueDate: start, currencyCode: 'IDR', currencyMinorUnit: 0, total: 100000, status: 'paid' } });
    const payment = await db.payment.create({ data: {
      invoiceId: invoice.id, date: start, currencyCode: 'IDR', amount: 100000, method: 'transfer',
    } });
    const match = await request(path + '/confirm', { invoiceId: invoice.id, paymentId: payment.id });
    const unlink = { mode: 'unlink', expectedVersion: match.version };
    const preview = await request(path + '/correction/preview', unlink);
    await request(path + '/correction', { ...unlink, reason, reviewVersion: preview.reviewVersion });
    expect(await request(history)).toMatchObject([{ hasHistory: true, blocked: null }]);
    await reject(changePath(id), stale.body);
    await reject(previewPath(id), cancel);
    const { body } = await review(id, move());
    expect(await request(changePath(id), body)).toMatchObject({ id });
    expect(await entries()).toMatchObject([{ id: entryId, account: second }]);
    expect(await db.payment.findUnique({ where: { id: payment.id } })).toEqual(payment);
  });

  it('moves and cancels a whole batch once, including signed debits, without posting money or losing the audit trail', async () => {
    const mapping = { columns: { date: 'date', reference: 'reference', description: 'description', amount: 'amount', currency: 'currency' },
      mode: 'signed', dateFormat: 'iso', numberFormat: 'plain', defaultCurrency: 'IDR', includeOutgoing: true };
    const input = { ...source(), csv: csv + '\n2025-02-02,REF2,Biaya,-2500,IDR', mapping };
    const { id, body: original, result } = await upload(input);
    expect(result).toMatchObject({ imported: 2, duplicates: 0 });
    expect(await statements()).toEqual([97500, 0]);
    const staleCancel = await review(id, cancel);
    const { preview, body } = await review(id, move());
    expect(preview).toMatchObject({ source: first, target: second, count: 2, from: day, to: '2025-02-02', warnings: [],
      rows: expect.arrayContaining([
        expect.objectContaining({ reference: 'REF1', direction: 'incoming', amount: 100000 }),
        expect.objectContaining({ reference: 'REF2', direction: 'outgoing', amount: 2500 }),
      ]) });
    expect(await statements()).toEqual([97500, 0]);
    for (const bad of [{ reason: '  ' }, { reason: true }, { reviewVersion: '0'.repeat(64) }, { revision: true }]) {
      await reject(changePath(id), { ...body, ...bad });
    }
    expect(await request(changePath(id), body)).toMatchObject({ id });
    expect(await request(changePath(id), body)).toMatchObject({ id });
    await reject(changePath(id), { ...body, reason: 'Alasan berbeda' });
    await reject(changePath(id), staleCancel.body);
    expect(await statements()).toEqual([0, 97500]);
    expect(await request(history)).toMatchObject([{ id, accountId: targetId, revision: 1, changes: [
      { action: 'move', source: first, target: second, actorName: expect.any(String), reason },
    ] }]);
    const remove = await review(id, { ...cancel, revision: 1 });
    expect(remove.preview).toMatchObject({ source: second, target: null, count: 2 });
    expect(await request(changePath(id), remove.body)).toMatchObject({ id });
    await close();
    expect(await request(changePath(id), remove.body)).toMatchObject({ id });
    expect(await request(changePath(id), body)).toMatchObject({ id });
    expect(await request('/import', original)).toEqual(result);
    expect(await statements()).toEqual([0, 0]);
    expect(await entries()).toEqual([]);
    expect(await request(history)).toMatchObject([{ id, revision: 2, cancelledAt: expect.any(String), changes: expect.arrayContaining([
      expect.objectContaining({ action: 'cancel', source: second, target: null, reason }),
      expect.objectContaining({ action: 'move', source: first, target: second, reason }),
    ]) }]);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
  });

  it('refuses invalid targets and detects both newly closed months and a changed target after preview', async () => {
    const other = await shop();
    const foreignId = await account('Asing', 'bank', 'IDR', start, other.businessId);
    const { id } = await upload();
    for (const target of [sourceId, foreignId, await account('Laci', 'cash'), await account('Dollar', 'bank', 'USD'),
      await account('Baru', 'bank', 'IDR', new Date('2025-02-02'))]) await reject(previewPath(id), move(target));
    await reject(previewPath(id), move(), other.owner);
    const pending = await review(id, move());
    await reject(changePath(id), pending.body, other.owner);
    await db.openingBalance.update({ where: { id: targetId }, data: { account: 'Cabang BRI', accountKey: 'cabang bri' } });
    expect(await check(changePath(id), pending.body)).toEqual({ status: 'changed' });
    await reject(changePath(id), pending.body);
    const change = await review(id, move());
    const remove = await review(id, cancel);
    await close();
    expect(await check(changePath(id), remove.body)).toEqual({ status: 'changed' });
    for (const body of [change.body, remove.body]) await reject(changePath(id), body);
    for (const input of [move(), cancel]) await reject(previewPath(id), input);
    expect(await request(history)).toMatchObject([{ id, revision: 0, blocked: 'closed' }]);
    expect(await statements()).toEqual([100000, 0]);
  });

  it.each(['invoice', 'reversed', 'split', 'expense'])('blocks the entire batch when one row becomes linked to %s', async kind => {
    const { id } = await upload({ ...source(), csv: csv + '\n2025-02-02,REF2,Lain,20000,IDR' });
    const pending = await review(id, move());
    const removal = await review(id, cancel);
    const [row] = await entries();
    if (kind === 'expense') {
      await db.bankStatementEntry.update({ where: { id: row.id }, data: { recordId: 'exp', recordKind: 'expense' } });
    } else {
      const buyer = await db.customer.create({ data: { businessId, name: 'Lia' } });
      for (const n of kind === 'split' ? [1, 2] : [1]) {
        const amount = kind === 'split' ? 50000 : 100000;
        const invoice = await db.invoice.create({ data: { businessId, customerId: buyer.id, invoiceNumber: 'INV-' + n,
          publicId: randomUUID(), issueDate: start, dueDate: start, currencyCode: 'IDR', currencyMinorUnit: 0, total: amount, status: 'sent' } });
        const payment = kind === 'reversed' ? null : await db.payment.create({ data: {
          invoiceId: invoice.id, date: start, currencyCode: 'IDR', amount, method: 'transfer',
        } });
        if (kind === 'split') {
          await db.bankAllocation.create({ data: {
            entryId: row.id, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, paymentId: payment!.id, amount,
          } });
        } else {
          await db.bankStatementEntry.update({ where: { id: row.id },
            data: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, paymentId: payment?.id } });
        }
      }
    }
    const before = await entries();
    expect(await check(changePath(id), removal.body)).toEqual({ status: 'changed' });
    for (const patch of [pending.body, removal.body]) await reject(changePath(id), patch);
    for (const patch of [move(), cancel]) await reject(previewPath(id), patch);
    expect(await request(history)).toMatchObject([{ id, blocked: 'linked', revision: 0, cancelledAt: null }]);
    expect(await entries()).toEqual(before);
  });

  it('allows only an authenticated owner to view, import or change batches', async () => {
    const { id, body } = await upload();
    const change = await review(id, move());
    expect((await call(history, undefined, '')).status).toBe(401);
    expect((await call('/import/status', importKey(body), '')).status).toBe(401);
    expect((await call(changePath(id) + '/status', change.body, '')).status).toBe(401);
    for (const role of ['admin', 'staff'] as const) {
      const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role, acceptedAt: start,
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } } } });
      const token = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, sessionVersion: 0, type: 'access' });
      for (const path of ['/accounts', history]) expect((await call(path, undefined, token)).status).toBe(403);
      for (const [path, payload] of [['/preview', source()], ['/import', body], [previewPath(id), move()],
        ['/import/status', importKey(body)], [changePath(id) + '/status', change.body],
        [changePath(id), change.body]] as const) expect((await call(path, payload, token)).status).toBe(403);
    }
    expect(await request(history)).toMatchObject([{ id, revision: 0 }]);
  });
});
