import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { PosService } from '../pos/pos.service';
import { readShift } from '../pos/shift';
import { ReceivablesService } from '../receivables/receivables.service';
import { MonthlyCloseService, type CloseRequest } from './monthly-close.service';
import { ReportsModule } from './reports.module';
import { ReportsService } from './reports.service';

describe('WIB monthly closing', () => {
  let app: INestApplication, endpoint: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  let dir: string, db: PrismaService, close: MonthlyCloseService, owner: CurrentUserData;
  const month = '2025-01';
  const last = new Date('2025-01-31T16:59:59.999Z');
  const next = new Date('2025-01-31T17:00:00Z');
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-close-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, ReportsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    endpoint = await app.getUrl() + '/reports/monthly-close';
    close = app.get(MonthlyCloseService);
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  async function business() {
    const email = randomUUID() + '@example.test';
    const row = await db.business.create({ data: { name: 'Demo', user: { create: { email, passwordHash: 'test' } } } });
    return { businessId: row.id, userId: row.userId, email };
  }
  beforeEach(async () => { owner = await business(); });
  const preview = (key = month) => close.preview(owner, key);
  it.each([false, true])('archives transfers crossing month-end without extra postings (fee alone: %s)', async feeOnly => {
    const { businessId, userId } = owner;
    const shared = { businessId, currencyCode: 'IDR', currencyMinorUnit: 0 };
    const bank = (account: string, amount: number) => db.openingBalance.create({ data: {
      ...shared, kind: 'bank', amount, account, accountKey: account, date: new Date('2025-01-01') } });
    const a = await bank('bca', 300000), b = await bank('bri', 0);
    const fee = feeOnly ? await db.expense.create({ data: { businessId, amount: 2500, date: last,
      categoryType: 'operational', cashAccountId: a.id, description: 'Biaya bank', currencyCode: 'IDR' } }) : null;
    const row = await db.internalTransfer.create({ data: { businessId, date: last, sourceId: a.id, targetId: b.id,
      fee: fee?.amount ?? 0n, feeExpenseId: fee?.id,
      amount: 200000, currencyCode: 'IDR', actorId: userId, requestId: randomUUID(), payloadHash: 'test' } });
    for (const incoming of [false, true]) {
      const account = incoming ? 'bri' : 'bca';
      await db.bankStatementEntry.create({ data: { ...shared, account, accountKey: account, amount: 200000,
        date: incoming && !feeOnly ? next : last, direction: incoming ? 'incoming' : 'outgoing', reference: randomUUID(),
        description: 'Transfer', recordKind: incoming ? 'internalIn' : 'internalOut', recordId: row.id } });
    }
    if (fee) {
      await db.bankStatementEntry.create({ data: { ...shared, account: 'bca', accountKey: 'bca', amount: fee.amount,
        date: next, direction: 'outgoing', reference: randomUUID(), description: 'Biaya', recordKind: 'expense', recordId: fee.id } });
      expect(await preview()).toMatchObject({ reviewRequired: true, checks: [{
        cashReconciliation: { actual: 297500, difference: 0 },
        transit: [{ outgoingDate: '2025-01-31', incomingDate: '2025-01-31', feeDate: '2025-02-01', fee: 2500 }],
        accounts: [{ balance: 97500, statementBalance: 100000 }, { balance: 200000, statementBalance: 200000 }],
      }] });
      expect((await preview('2025-02')).checks[0]).toMatchObject({ transit: [] });
      return;
    }
    const transit = [{ source: 'bca', target: 'bri', date: '2025-01-31', outgoingDate: '2025-01-31',
      incomingDate: '2025-02-01', amount: 200000, fee: 0 }];
    const result = await preview();
    expect(result).toMatchObject({ reviewRequired: true, checks: [{ transit, cashReconciliation: { actual: 300000, difference: 0 },
      accounts: [{ balance: 100000, statementBalance: 100000 }, { balance: 200000 }] }] });
    expect(result.checks[0].accounts[1]).not.toHaveProperty('statementBalance');
    const lock = await save({ ...await action(), acknowledgeWarnings: true });
    expect(await close.archive(owner, lock.id)).toMatchObject({ checks: [{ transit }] });
    expect((await preview('2025-02')).checks[0]).toMatchObject({ transit: [], accounts: [
      { balance: 100000, statementBalance: 100000 }, { balance: 200000, statementBalance: 200000 }] });
  });
  const save = (dto: CloseRequest) => close.save(owner, dto);
  async function action(key = month, opening = false): Promise<CloseRequest> {
    return { month: key, action: opening ? 'reopen' : 'close', requestId: randomUUID(),
      expectedVersion: (await preview(key)).version, reason: opening ? 'Periksa ulang dokumen' : undefined };
  }
  const expense = (amount: number, date = last, currencyCode = 'IDR') => db.expense.create({
    data: { businessId: owner.businessId, currencyCode, date, amount, categoryType: 'other', description: 'Belanja' },
  });

  async function request(path: string, input?: CloseRequest, user = owner, membershipId?: string) {
    const token = jwt.sign({ sub: user.userId, businessId: user.businessId, membershipId, sessionVersion: 0, type: 'access' });
    const res = await fetch(endpoint + path, { method: input ? 'POST' : 'GET', body: input && JSON.stringify(input),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    return { status: res.status, cache: res.headers.get('cache-control'), data: (await res.json()).data };
  }

  describe('register shifts', () => {
    const start = new Date('2024-12-31T17:00:00Z');
    const shift = () => ({ businessId: owner.businessId, cashierId: owner.userId, cashierName: 'Kasir',
      currencyCode: 'IDR', currencyMinorUnit: 0, openingCash: 1000, openedAt: start });

    it('blocks even an unlinked open drawer and rejects stale months without leaking the next count', async () => {
      const before = await action();
      await db.pOSSession.create({ data: { ...shift(), businessId: (await business()).businessId } });
      await db.pOSSession.create({ data: { ...shift(), openedAt: next } });
      expect((await preview()).version).toBe(before.expectedVersion);
      const row = await db.pOSSession.create({ data: { ...shift(), openedAt: last } });
      await expect(save(before)).rejects.toThrow(/berubah/i);
      expect(await preview()).toMatchObject({ canClose: false, shifts: {
        openCount: 1, carryoverCount: 0, closedCount: 0, unresolvedCount: 0, summaries: [],
        exceptions: [{ status: 'open', sessionId: row.id, closedAt: null, difference: null }],
      } });
      await expect(save({ ...await action(), acknowledgeWarnings: true })).rejects.toThrow(/sif/i);
      await db.pOSSession.update({ where: { id: row.id }, data: { closedAt: next, closingCash: 812 } });
      const carryover = { openCount: 0, carryoverCount: 1, closedCount: 0, unresolvedCount: 0, summaries: [],
        exceptions: [{ status: 'carryover', sessionId: row.id, closedAt: null, difference: null }] };
      expect(await preview()).toMatchObject({ canClose: true, shifts: carryover });
      const closed = await save(await action());
      expect(await preview('2025-02')).toMatchObject({ canClose: false, shifts: {
        openCount: 1, carryoverCount: 0, closedCount: 1, unresolvedCount: 1,
        summaries: [{ cashierId: owner.userId, difference: -188, absoluteDifference: 188 }],
      } });
      await db.pOSSession.update({ where: { id: row.id }, data: { closingCash: 1000 } });
      expect(await close.archive(owner, closed.id)).toMatchObject({ shifts: carryover });
    });

    it('archives the handover, count and approval independently and rechecks stale approvals inside the close', async () => {
      const previous = await db.pOSSession.create({ data: { ...shift(), closedAt: start, closingCash: 1000 } });
      const row = await db.pOSSession.create({ data: { ...shift(), openingCash: 950, closingCash: 980,
        previousSessionId: previous.id, previousCash: 1000, openingReason: 'Hitung ulang', closingReason: 'Lebih', closedAt: last } });
      const where = { id: row.id };
      await expect(save({ ...await action(), acknowledgeWarnings: true })).rejects.toThrow(/sif/i);
      const approve = async (reason: string) => new PosService(db).reviewSession(owner.businessId, row.id, owner.userId, {
        requestId: randomUUID(), reason, expectedVersion: (await readShift(db, owner.businessId, row.id)).shiftVersion,
      });
      const shifts = (difference: number, reviewReason: string) => ({ closedCount: 2, unresolvedCount: 0,
        summaries: [{ openingDifference: -50, absoluteOpeningDifference: 50, difference, absoluteDifference: difference }],
        exceptions: [{ sessionId: row.id, status: 'approved', openingDifference: -50, openingReason: 'Hitung ulang',
          difference, reason: 'Lebih', reviewer: owner.email, reviewReason, reviewedAt: expect.any(String) }] });
      await approve('Sudah dicek');
      expect(await preview()).toMatchObject({ canClose: true, shifts: shifts(30, 'Sudah dicek') });
      const first = await action();
      await db.pOSDrawerMovement.create({ data: { sessionId: row.id, businessId: owner.businessId,
        kind: 'expense', actorId: owner.userId, actorName: 'Pemilik', amount: 100, reason: 'Belanja',
        createdAt: last, payloadHash: 'test', requestId: randomUUID() } });
      await expect(save(first)).rejects.toThrow(/berubah/i);
      expect(await preview()).toMatchObject({ canClose: false, shifts: { unresolvedCount: 1,
        exceptions: [{ status: 'unresolved', difference: 130 }] } });
      await approve('Dicek kembali');
      const lock = await save(await action());
      await save(await action(month, true));
      await db.pOSSession.update({ where, data: { reviewReason: 'Lain' } });
      expect(await close.archive(owner, lock.id)).toMatchObject({ shifts: shifts(130, 'Dicek kembali') });
    });

    it('allows old uncounted shifts, preserves units and invalidates a changed count even when net totals match', async () => {
      const old = { ...shift(), currencyCode: null, currencyMinorUnit: null, closedAt: last };
      await db.pOSSession.createMany({ data: Array.from({ length: 200 }, () => old) });
      const counted = await db.pOSSession.create({ data: { ...shift(), openedAt: last, closedAt: last, closingCash: 1000 } });
      const first = await action();
      expect(await preview()).toMatchObject({ canClose: true, shifts: { closedCount: 201, unresolvedCount: 0,
        summaries: [{ currencyCode: null, currencyMinorUnit: null, closedCount: 200 },
          { currencyCode: 'IDR', currencyMinorUnit: 0, closedCount: 1 }], exceptions: [] } });
      await db.pOSSession.update({ where: { id: counted.id }, data: { openingCash: 1300, closingCash: 1300 } });
      await expect(save(first)).rejects.toThrow(/berubah/i);
      const locked = await save(await action());
      await db.pOSSession.update({ where: { id: counted.id }, data: { closingCash: 900 } });
      expect(await preview()).toMatchObject({ canReopen: true, shifts: { unresolvedCount: 1 } });
      await save(await action(month, true));
      expect(await close.archive(owner, locked.id)).toMatchObject({ shifts: { closedCount: 201, exceptions: [] } });
    });

    it('keeps opposing differences separate by cashier and currency including older unresolved counts', async () => {
      const prior = new Date(start.valueOf() - 1);
      await db.pOSSession.createMany({ data: [
        { ...shift(), openedAt: prior, closedAt: prior, closingCash: 900 },
        { ...shift(), closedAt: start, closingCash: 500 },
        { ...shift(), closedAt: last, closingCash: 1500 },
        { ...shift(), currencyCode: 'USD', currencyMinorUnit: 2, closedAt: last, closingCash: 1200 },
        { ...shift(), cashierId: 'b', closedAt: last, closingCash: 1000 },
      ] });
      const result = await preview();
      expect(result).toMatchObject({ canClose: false, shifts: { openCount: 0, closedCount: 4, unresolvedCount: 4,
        summaries: expect.arrayContaining([
          expect.objectContaining({ cashierId: owner.userId, currencyCode: 'IDR', closedCount: 2, unresolvedCount: 2,
            difference: 0, absoluteDifference: 1000, openingDifference: 0, absoluteOpeningDifference: 0 }),
          expect.objectContaining({ cashierId: owner.userId, currencyCode: 'USD', currencyMinorUnit: 2, difference: 200 }),
          expect.objectContaining({ cashierId: 'b', currencyCode: 'IDR', closedCount: 1, unresolvedCount: 0 }),
        ]), exceptions: expect.arrayContaining([
          expect.objectContaining({ status: 'unresolved', difference: -100 }),
        ]) } });
      await expect(save({ ...await action(), acknowledgeWarnings: true })).rejects.toThrow(/sif/i);
      await db.pOSSession.updateMany({ where: { businessId: owner.businessId, closedAt: { gte: start } },
        data: { closingCash: 1000 } });
      await expect(save({ ...await action(), acknowledgeWarnings: true })).rejects.toThrow(/sif/i);
      expect(await db.monthlyClosure.count({ where: { businessId: owner.businessId } })).toBe(0);
      await db.pOSSession.updateMany({ where: { businessId: owner.businessId }, data: { closingCash: 1000 } });
      const lock = await save(await action());
      expect(await close.archive(owner, lock.id)).toMatchObject({ shifts: { closedCount: 4, unresolvedCount: 0,
        summaries: expect.arrayContaining([expect.objectContaining({ currencyCode: 'IDR', closedCount: 2 })]), exceptions: [] } });
    });
  });

  it('recovers lost close and reopen results after another close without changing the lock or either archive', async () => {
    const { businessId } = owner;
    const state = () => Promise.all([
      db.business.findUniqueOrThrow({ where: { id: businessId }, select: { closingRevision: true, closedThrough: true } }),
      db.monthlyClosure.findMany({ where: { businessId }, orderBy: { revision: 'asc' } }),
      db.auditLog.count({ where: { businessId, resource: 'monthly-close' } }),
    ]);
    await expense(150);
    const lock = await action();
    const original = await request('', lock);
    expect(original.status).toBe(201);
    const unlock = await action(month, true);
    const reopened = await request('', unlock);
    expect(reopened.status).toBe(201);
    await expense(50);
    const latest = await save(await action());
    const before = await state();
    expect(before[0]).toEqual({ closingRevision: 3, closedThrough: month });
    expect(before[1].map(r => r.id)).toEqual([original.data.id, reopened.data.id, latest.id]);
    expect(before[2]).toBe(3);
    for (const [attempt, result] of [[lock, original], [unlock, reopened]] as const) {
      for (const key of [attempt.requestId, attempt.requestId.toUpperCase()]) {
        expect(await request('/requests/' + key)).toEqual({ status: 200, cache: 'private, no-store',
          data: { status: 'saved', id: result.data.id, month, action: attempt.action } });
      }
      expect((await request('', attempt)).data).toEqual(result.data);
      expect((await request('', { ...attempt, requestId: randomUUID() })).status).toBe(409);
    }
    expect(await state()).toEqual(before);
  });

  it('validates references like the original save and scopes results to the current owner, business and actor', async () => {
    const attempt = { ...await action(), requestId: 'de305d54-75b4-131b-adb2-eb6b9e546014' };
    const path = '/requests/' + attempt.requestId;
    expect((await request(path)).data).toEqual({ status: 'missing' });
    expect((await request('', attempt)).status).toBe(201);
    expect((await request(path)).data.status).toBe('saved');
    expect((await request(path, undefined, await business())).data).toEqual({ status: 'missing' });
    for (const key of ['invalid', 'de305d54-75b4-931b-adb2-eb6b9e546014']) {
      expect((await request('/requests/' + key)).status).toBe(400);
      expect((await request('', { ...attempt, requestId: key })).status).toBe(400);
    }
    const { businessId } = owner;
    const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
      role: 'admin', acceptedAt: last, user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
    expect((await request(path, undefined, { ...owner, userId: member.userId }, member.id)).status).toBe(403);
    await db.monthlyClosure.updateMany({ where: { businessId }, data: { actorId: 'previous-owner' } });
    expect((await request(path)).status).toBe(409);
  });

  it('allows reopening but blocks closing through an unposted gateway date even with warnings acknowledged', async () => {
    const { businessId } = owner;
    const customer = await db.customer.create({ data: { businessId, name: 'Buyer' } });
    const doc = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: randomUUID(), publicId: randomUUID(),
      issueDate: last, dueDate: next, status: 'sent', total: 300, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await save(await action());
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    const link = await db.paymentLink.create({ data: { configId: config.id, invoiceId: doc.id, status: 'PAID', paymentUrl: 'fixture',
      amount: doc.total, paidAt: last, expiresAt: next, pendingPayment: { create: {
        externalId: 'test', amount: doc.total, paidAt: last, isSandbox: true,
      } } } });
    expect(await preview()).toMatchObject({ pendingGatewayCount: 1, canReopen: true });
    await save(await action(month, true));
    await expect(save({ ...await action(), acknowledgeWarnings: true })).rejects.toThrow(/Midtrans/);
    await db.pendingGatewayPayment.update({ where: { linkId: link.id }, data: { paidAt: next } });
    expect(await preview()).toMatchObject({ pendingGatewayCount: 0, canClose: true });
    await db.invoice.update({ where: { id: doc.id }, data: { status: 'draft' } });
    expect(await preview()).toMatchObject({ pendingGatewayCount: 1, canClose: false });
  });

  it('archives actual reports for each currency through the last millisecond WIB, with history, retry and isolation', async () => {
    await expense(125);
    await expense(75, next);
    await expense(201, last, 'USD');
    const request = await action();
    const [first, retry] = await Promise.all([save(request), save(request)]);
    expect(first).toEqual(retry);
    const report = await close.archive(owner, first.id);
    expect(report.reports).toMatchObject([
      { currencyCode: 'IDR', profitLoss: { totalExpenses: 125, netProfit: -125 }, cashFlow: { netCashFlow: -125 },
        balanceSheet: { asOf: last.toISOString(), assets: { cash: -125 } },
        ledger: { summary: { totalDebit: 125, transactionCount: 1 }, entries: [{ debit: 125 }] } },
      { currencyCode: 'USD', currencyMinorUnit: 2, profitLoss: { netProfit: -201 }, cashFlow: { netCashFlow: -201 },
        balanceSheet: { asOf: last.toISOString(), assets: { cash: -201 } } },
    ]);
    const other = await business();
    await expect(close.archive(other, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(close.preview({ ...other, businessId: owner.businessId }, month)).rejects.toMatchObject({ status: 403 });
    expect(await preview()).toMatchObject({ closedThrough: month, canReopen: true, canClose: false, history: [{ id: first.id }] });
    expect((await preview('2025-02')).reports[0].profitLoss.netProfit).toBe(-75);
    await expect(save({ ...request, month: '2025-02' })).rejects.toMatchObject({ status: 409 });
    expect(await db.auditLog.count({ where: { businessId: owner.businessId, resource: 'monthly-close' } })).toBe(1);
  });

  it('keeps the month-end receivable despite a later settlement and archives opening-only currencies', async () => {
    const { businessId } = owner;
    const buyer = await db.customer.create({ data: { businessId, name: 'Pembeli' } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: buyer.id, invoiceNumber: 'INV-FEB', publicId: randomUUID(),
      issueDate: last, dueDate: next, currencyCode: 'IDR', currencyMinorUnit: 0, total: 1000000, taxAmount: 100000, status: 'paid',
      payments: { create: { amount: 1000000, currencyCode: 'IDR', method: 'transfer', date: next } } } });
    const start = await db.openingBalance.create({ data: { businessId, currencyCode: 'USD', currencyMinorUnit: 2, amount: 200,
      date: last, account: 'Bank', accountKey: 'bank', kind: 'bank' } });
    const stale = await action();
    await db.openingBalance.update({ where: { id: start.id }, data: { amount: 250 } });
    await expect(save(stale)).rejects.toMatchObject({ status: 409 });
    const saved = await save({ ...await action(), bankBalances: [{ accountId: start.id, amount: '250' }] });
    const read = () => close.archive(owner, saved.id);
    const reports = (await read()).reports;
    expect(reports).toMatchObject([
      { balanceSheet: { asOf: last.toISOString(), assets: { cash: 0, receivables: 1000000 }, tax: { collected: 0, outstanding: 100000 },
        invoiceCounts: { paid: 0, outstanding: 1 } } },
      { currencyCode: 'USD', balanceSheet: { assets: { cash: 250 }, openingCash: 250 } },
    ]);
    await expense(100, next);
    const service = new ReportsService(db, new ReceivablesService(db));
    expect(await service.getBalanceSheet(businessId, 'IDR', '2025-02-01')).toMatchObject({
      assets: { cash: 999900, receivables: 0 }, tax: { collected: 100000, outstanding: 0 }, invoiceCounts: { paid: 1, outstanding: 0 },
    });
    for (const invalid of ['2025-02-29', '2025-02-01T00:00:00Z', '2099-12-01', '']) {
      await expect(service.getBalanceSheet(businessId, 'IDR', invalid)).rejects.toMatchObject({ status: 400 });
    }
    await save(await action(month, true));
    await db.invoice.update({ where: { id: invoice.id }, data: { total: 1100000 } });
    expect((await read()).reports).toEqual(reports);
  });

  it('keeps future cash entries out of today and includes currencies held only in stock at closing', async () => {
    await expense(100, new Date('2099-03-02'));
    const { businessId } = owner;
    const product = await db.product.create({ data: { businessId, name: 'Biji kopi', createdAt: last, trackStock: true,
      currentStock: 0, unitCost: 202n, unitCostCurrencyCode: 'USD' } });
    await db.stockMovement.create({ data: { businessId, productId: product.id, kind: 'opening', createdAt: last, currencyCode: 'USD',
      previousStock: 0, delta: 2, currentStock: 2, stockValue: '405', unitCost: 203n } });
    await db.stockMovement.create({ data: { businessId, productId: product.id, kind: 'delivery', createdAt: next, currencyCode: 'USD',
      previousStock: 2, delta: -2, currentStock: 0, stockValue: '0', unitCost: 203n } });
    const service = new ReportsService(db, new ReceivablesService(db));
    const current = await service.getBalanceSheet(businessId);
    expect(current.assets.cash).toBe(0);
    expect(current).toEqual(await service.getBalanceSheet(businessId, 'IDR', jakartaDateKey(new Date())));
    const archived = await close.archive(owner, (await save(await action())).id);
    expect(archived.reports).toMatchObject([
      { currencyCode: 'IDR', balanceSheet: { assets: { cash: 0 } } },
      { currencyCode: 'USD', balanceSheet: { assets: { inventory: 405 }, inventoryValuation: { historyIncomplete: false } } },
    ]);
  });

  it('requires the owner to acknowledge incomplete unsold stock and preserves the reasons in the archive', async () => {
    const { businessId } = owner;
    const create = (name: string) => db.product.create({ data: { businessId, name, createdAt: last, trackStock: true, currentStock: 2 } });
    const tin = await create('Kaleng');
    const bag = await create('Kantong');
    await db.stockMovement.create({ data: { businessId, productId: tin.id, kind: 'opening', createdAt: last,
      previousStock: 0, delta: 2, currentStock: 2 } });
    const before = await preview();
    expect(before).toMatchObject({ reviewRequired: true, missingCostCount: 0, checks: [{ stock: expect.arrayContaining([
      { id: tin.id, name: 'Kaleng', reason: 'cost' }, { id: bag.id, name: 'Kantong', reason: 'history' },
    ]) }] });
    const request = await action();
    await expect(save(request)).rejects.toMatchObject({ status: 409 });
    const saved = await save({ ...request, acknowledgeWarnings: true });
    await db.product.update({ where: { id: tin.id }, data: { name: 'Produk baru' } });
    expect(await close.archive(owner, saved.id)).toMatchObject({ acknowledged: true, checks: before.checks });
  });

  it('validates physical counts in minor units and never adjusts cash on close or replay', async () => {
    const { businessId } = owner;
    const till = await db.openingBalance.create({ data: { businessId, kind: 'cash', account: 'Laci', accountKey: 'laci',
      currencyCode: 'USD', currencyMinorUnit: 2, amount: 400, date: last } });
    const count = { accountId: till.id, amount: '398' };
    const body = { ...await action(), cashCounts: [count], acknowledgeWarnings: true };
    await expect(save({ ...body, acknowledgeWarnings: false })).rejects.toMatchObject({ status: 409 });
    for (const cashCounts of [[count, count], [{ ...count, amount: '-1' }], [{ ...count, accountId: 'foreign' }]]) {
      await expect(save({ ...body, cashCounts })).rejects.toMatchObject({ status: 400 });
    }
    const saved = await save(body);
    expect(await save(body)).toEqual(saved);
    await expect(save({ ...body, cashCounts: [{ ...count, amount: '400' }] })).rejects.toMatchObject({ status: 409 });
    const archive = await close.archive(owner, saved.id);
    expect(archive).toMatchObject({ reviewRequired: true, acknowledged: true });
    expect(archive.checks[1].accounts).toMatchObject([{ balance: 400, actual: '398' }]);
    expect(archive.reports[1].balanceSheet.assets.cash).toBe(400);
  });

  it('requires acknowledgement for missing or differing bank balances and archives the independent comparison', async () => {
    const bank = await db.openingBalance.create({ data: { businessId: owner.businessId, kind: 'bank',
      account: 'Bank', accountKey: 'bank', currencyCode: 'IDR', currencyMinorUnit: 0, amount: 500000, date: last } });
    const request = await action();
    const bankBalances = [{ accountId: bank.id, amount: '493500' }];
    await expect(save(request)).rejects.toMatchObject({ status: 409 });
    await expect(save({ ...request, bankBalances })).rejects.toMatchObject({ status: 409 });
    const body = { ...request, bankBalances, acknowledgeWarnings: true };
    const saved = await save(body);
    expect(await save(body)).toEqual(saved);
    await expect(save({ ...body, bankBalances: [] })).rejects.toMatchObject({ status: 409 });
    expect(await close.archive(owner, saved.id)).toMatchObject({ reviewRequired: true, acknowledged: true,
      checks: [{ bankVerification: true, accounts: [{ balance: 500000, actual: '493500' }] }] });
    expect(await db.expense.count({ where: { businessId: owner.businessId } })).toBe(0);
    await save(await action(month, true));
    const verified = await save({ ...await action(), bankBalances: [{ accountId: bank.id, amount: '500000' }] });
    expect(await close.archive(owner, verified.id)).toMatchObject({ reviewRequired: false });
    expect(await close.archive(owner, saved.id)).toMatchObject({ checks: [{ accounts: [{ actual: '493500' }] }] });
  });

  it('keeps bank balances signed and distinct from physical cash, other owners and future accounts', async () => {
    const data = { businessId: owner.businessId, kind: 'bank', account: 'USD', accountKey: 'usd',
      currencyCode: 'USD', currencyMinorUnit: 2, amount: 200, date: last };
    const bank = await db.openingBalance.create({ data });
    const cash = await db.openingBalance.create({ data: { ...data, kind: 'cash', accountKey: 'cash', account: 'Cash' } });
    const foreign = await db.openingBalance.create({ data: { ...data, businessId: (await business()).businessId } });
    const future = await db.openingBalance.create({ data: { ...data, date: next, accountKey: 'other', account: 'Other' } });
    const request = { ...await action(), acknowledgeWarnings: true };
    const row = { accountId: bank.id, amount: '-28' };
    for (const bankBalances of [[row, row], ...[cash, foreign, future].map(a => [{ ...row, accountId: a.id }]),
      ...['1.00', '-0', '003', '2e1', ''].map(amount => [{ ...row, amount }])]) {
      await expect(save({ ...request, bankBalances })).rejects.toMatchObject({ status: 400 });
    }
    const saved = await save({ ...request, bankBalances: [row] });
    expect((await close.archive(owner, saved.id)).checks[1].accounts).toContainEqual(expect.objectContaining({ actual: '-28' }));
  });

  it('reconciles opening adjustments, cash flows and closing cash in the same units at the WIB cutoff', async () => {
    const account = { businessId: owner.businessId, kind: 'bank', currencyCode: 'USD', currencyMinorUnit: 2 };
    await db.openingBalance.createMany({ data: [
      { ...account, account: 'A', accountKey: 'a', date: new Date('2024-12-31T16:59:59Z'), amount: 350 },
      { ...account, account: 'B', accountKey: 'b', date: last, amount: 40 },
      { ...account, account: 'C', accountKey: 'c', date: next, amount: 80 },
    ] });
    await db.bankStatementEntry.create({ data: { businessId: owner.businessId, currencyCode: 'USD', currencyMinorUnit: 3,
      account: 'A', accountKey: 'a', reference: '1', description: 'Cash', amount: 300, date: last } });
    await expense(15, last, 'USD');
    await expense(10, next, 'USD');
    const check = { currencyCode: 'USD', currencyMinorUnit: 3, cashReconciliation: { opening: 3500,
      openingAdjustments: 400, netFlow: -150, expected: 3750, actual: 3750, difference: 0 } };
    expect(await preview()).toMatchObject({ canClose: true, checks: expect.arrayContaining([expect.objectContaining(check)]) });
    const saved = await save({ ...await action(), acknowledgeWarnings: true });
    expect((await close.archive(owner, saved.id)).checks[1]).toMatchObject(check);
  });

  it('blocks a discrepant cash flow even when warnings are acknowledged', async () => {
    const reports = new ReportsService(db, new ReceivablesService(db));
    const flow = await reports.getCashFlowStatement(owner.businessId, { currencyCode: 'IDR' });
    jest.spyOn(reports, 'getCashFlowStatement').mockResolvedValue({ ...flow, netCashFlow: 123 });
    const guarded = new MonthlyCloseService(db, reports);
    const review = await guarded.preview(owner, month);
    expect(review).toMatchObject({ canClose: false, checks: [{ cashReconciliation: { difference: -123 } }] });
    await expect(guarded.save(owner, { ...await action(), expectedVersion: review.version, acknowledgeWarnings: true }))
      .rejects.toMatchObject({ status: 409 });
    expect((await preview()).history).toHaveLength(0);
  });

  it('preserves bank discrepancies and invalidates stale confirmations even when unmatched counts stay equal', async () => {
    const { businessId } = owner;
    const account = { businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account: 'Bank', accountKey: 'bank', date: last };
    await db.openingBalance.create({ data: { ...account, kind: 'bank', amount: 2000 } });
    const statement = await db.bankStatementEntry.create({ data: { ...account, description: 'Setor', reference: 'REF', amount: 50 } });
    const body = { ...await action(), acknowledgeWarnings: true };
    await db.bankStatementEntry.update({ where: { id: statement.id }, data: { amount: 100 } });
    await expect(save(body)).rejects.toMatchObject({ status: 409 });
    expect(await preview()).toMatchObject({ reviewRequired: true, unmatchedCount: 1,
      checks: [{ accounts: [{ balance: 2000, statementBalance: 2100 }] }] });
  });

  it('distinguishes later settlements from legacy paid flags without evidence', async () => {
    const { businessId } = owner;
    const { id: customerId } = await db.customer.create({ data: { businessId, name: 'Pembeli' } });
    const tomorrow = new Date(Date.now() + 86_400_000);
    const other = await db.customer.create({ data: { businessId, name: 'Pelanggan lain' } });
    for (const kind of ['legacy', 'payment', 'credit', 'wrong-customer']) {
      const invoice = await db.invoice.create({ data: {
        businessId, customerId, invoiceNumber: kind, publicId: randomUUID(), issueDate: last, dueDate: next,
        currencyCode: 'IDR', currencyMinorUnit: 0, total: 400, status: 'paid',
        payments: kind === 'payment' ? { create: { date: tomorrow, amount: 400, currencyCode: 'IDR', method: 'cash' } } : undefined,
      } });
      if (kind === 'credit' || kind === 'wrong-customer') await db.creditNote.create({ data: {
        businessId, customerId: kind === 'credit' ? customerId : other.id, invoiceId: invoice.id,
        currencyCode: 'IDR', issueDate: last, appliedAt: next,
        status: 'applied', appliedAmount: 400, creditNoteNumber: kind,
      } });
    }
    const service = new ReportsService(db, new ReceivablesService(db));
    expect((await service.getBalanceSheet(businessId, 'IDR', '2025-01-31')).assets).toMatchObject({ cash: 0, receivables: 800 });
    expect((await service.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 0, receivables: 400 });
  });

  it('uses dated credits, advances, refunded balances and return reversals at the WIB cutoff', async () => {
    const { businessId } = owner;
    const buyer = await db.customer.create({ data: { businessId, name: 'Customer' } });
    const create = (total: number, issueDate: Date, paid: number) => db.invoice.create({ data: {
      businessId, customerId: buyer.id, invoiceNumber: randomUUID(), publicId: randomUUID(),
      issueDate, dueDate: next, currencyCode: 'IDR', currencyMinorUnit: 0, total, status: paid >= total ? 'paid' : 'partial',
      payments: { create: { date: last, amount: paid, currencyCode: 'IDR', method: 'cash' } },
    } });
    const sale = await create(1000, last, 200);
    const extra = await create(500, last, 600);
    await create(900, next, 90);
    await db.creditNote.create({ data: { businessId, customerId: buyer.id, invoiceId: sale.id, currencyCode: 'IDR',
      issueDate: last, appliedAt: last, cancelledAt: next, status: 'cancelled', appliedAmount: 300, creditNoteNumber: 'N-1' } });
    await db.salesReturn.create({ data: { businessId, invoiceId: sale.id, currencyCode: 'IDR', requestId: randomUUID(),
      payloadHash: 'x', publicId: randomUUID(), returnNumber: 'R-1', createdAt: last, reversedAt: next, total: 50,
      creditAmount: 0, refundAmount: 50, remainingAfter: 500, actorId: owner.userId, reason: 'Retur barang' } });
    await db.customerBalanceUse.create({ data: { businessId, requestId: randomUUID(), payloadHash: 'test', sourceInvoiceId: extra.id,
      kind: 'refund', amount: 80, currencyCode: 'IDR', date: next, reason: 'Refund', actorName: 'Owner', method: 'cash' } });
    const service = new ReportsService(db, new ReceivablesService(db));
    expect(await service.getBalanceSheet(businessId, 'IDR', '2025-01-31')).toMatchObject({
      assets: { cash: 840, receivables: 500 }, customerRefunds: 50, liabilities: { customerBalances: 190 },
    });
    expect(await service.getBalanceSheet(businessId, 'IDR', '2025-02-01')).toMatchObject({
      assets: { cash: 810, receivables: 1610 }, customerRefunds: 80, liabilities: { customerBalances: 20 },
    });
  });

  it('invalidates stale previews, including close/reopen cycles, and preserves older snapshots', async () => {
    const outdated = await action();
    await expense(1);
    await expect(save(outdated)).rejects.toMatchObject({ status: 409 });
    const fresh = await action();
    const first = await save(fresh);
    await expect(save(await action('2025-03'))).rejects.toMatchObject({ status: 409 });
    await save(await action('2025-02'));
    await expect(save(await action(month, true))).rejects.toMatchObject({ status: 409 });
    const undo = await action('2025-02', true);
    await expect(save({ ...undo, reason: '   ' })).rejects.toMatchObject({ status: 400 });
    expect((await save(undo)).closedThrough).toBe(month);
    expect((await save(await action(month, true))).closedThrough).toBeNull();
    await expect(save({ ...fresh, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expense(2);
    const latest = await save(await action());
    expect((await close.archive(owner, first.id)).reports[0].profitLoss.netProfit).toBe(-1);
    expect((await close.archive(owner, latest.id)).reports[0].profitLoss.netProfit).toBe(-3);
    expect((await preview()).history.map(row => row.action)).toEqual(['close','reopen','reopen','close','close']);
  });

  it('requires acknowledgement of incomplete costs, drafts and unmatched statements, and refuses unfinished months', async () => {
    const businessId = owner.businessId;
    const customer = await db.customer.create({ data: { businessId, name: 'Buyer' } });
    for (const status of ['paid', 'draft'] as const) {
      await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: randomUUID(), publicId: randomUUID(),
        issueDate: last, dueDate: next, status, total: 300, currencyCode: 'IDR', currencyMinorUnit: 0,
        items: { create: { description: 'Kain', qty: 1, unitPrice: 300, total: 300 } },
        payments: status === 'paid' ? { create: { date: last, amount: 300, currencyCode: 'IDR', method: 'cash' } } : undefined } });
    }
    await db.bankStatementEntry.create({ data: { businessId, date: last, amount: 50, currencyCode: 'IDR', currencyMinorUnit: 0,
      account: 'Kas', accountKey: 'kas', reference: 'A', description: 'Belum cocok' } });
    expect(await preview()).toMatchObject({ draftCount: 1, missingCostCount: 1, unmatchedCount: 1 });
    await expect(preview('2025-13')).rejects.toMatchObject({ status: 400 });
    await expect(save(await action(jakartaDateKey(new Date()).slice(0, 7)))).rejects.toMatchObject({ status: 409 });
    const body = await action();
    await expect(save(body)).rejects.toMatchObject({ status: 409 });
    await save({ ...body, acknowledgeWarnings: true });
    expect((await preview()).closedThrough).toBe(month);
  });

  it('rolls the archive and period lock back if the audit cannot be written', async () => {
    await db.$executeRawUnsafe("CREATE TRIGGER fail_close BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'test'); END");
    try {
      await expect(save(await action())).rejects.toThrow();
      expect(await preview()).toMatchObject({ history: [], closedThrough: null });
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_close');
    }
  });
});
