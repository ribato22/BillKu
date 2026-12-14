import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { MonthlyCloseService, type CloseRequest } from './monthly-close.service';
import { ReportsService } from './reports.service';

describe('WIB monthly closing', () => {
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
    close = new MonthlyCloseService(db, new ReportsService(db, new ReceivablesService(db)));
  }, 30000);
  afterAll(async () => {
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
  const save = (dto: CloseRequest) => close.save(owner, dto);
  async function action(key = month, opening = false): Promise<CloseRequest> {
    return { month: key, action: opening ? 'reopen' : 'close', requestId: randomUUID(),
      expectedVersion: (await preview(key)).version, reason: opening ? 'Periksa ulang dokumen' : undefined };
  }
  const expense = (amount: number, date = last, currencyCode = 'IDR') => db.expense.create({
    data: { businessId: owner.businessId, currencyCode, date, amount, categoryType: 'other', description: 'Belanja' },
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
        ledger: { summary: { totalDebit: 125, transactionCount: 1 }, entries: [{ debit: 125 }] } },
      { currencyCode: 'USD', currencyMinorUnit: 2, profitLoss: { netProfit: -201 }, cashFlow: { netCashFlow: -201 } },
    ]);
    const other = await business();
    await expect(close.archive(other, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(close.preview({ ...other, businessId: owner.businessId }, month)).rejects.toMatchObject({ status: 403 });
    expect(await preview()).toMatchObject({ closedThrough: month, canReopen: true, canClose: false, history: [{ id: first.id }] });
    expect((await preview('2025-02')).reports[0].profitLoss.netProfit).toBe(-75);
    await expect(save({ ...request, month: '2025-02' })).rejects.toMatchObject({ status: 409 });
    expect(await db.auditLog.count({ where: { businessId: owner.businessId, resource: 'monthly-close' } })).toBe(1);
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
