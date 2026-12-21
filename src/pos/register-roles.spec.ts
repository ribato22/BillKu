import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { AuthService } from '../auth/auth.service';
import { EmailService } from '../email/email.service';
import { RolesService } from '../roles/roles.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsModule } from '../reports/reports.module';
import { PosModule } from './pos.module';

describe('register roles over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  let db: PrismaService, app: INestApplication, directory: string, origin: string;
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-permissions-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    const module = await Test.createTestingModule({ imports: [PrismaModule, PosModule, ReportsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  async function call(token: string, path: string, body?: object) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
    return { status: response.status, data: (await response.json()).data };
  }
  it('separates shifts and ticket powers, including replay, price integrity and mid-session revocation', async () => {
    const auth = new AuthService(db, jwt, {} as EmailService);
    const roles = new RolesService(db);
    const password = 'test-password-only';
    const owner = await auth.register('owner@example.test', password, 'Toko');
    const businessId = owner.business.id;
    const joinTeam = async (role: 'cashier' | 'supervisor' | 'admin') => {
      const email = role + '@example.test';
      const invite = await roles.inviteMember(businessId, email, role, owner.user.id);
      const accepted = await auth.acceptInvite(new URLSearchParams(invite.invitePath.split('#')[1]).get('token')!, email, password);
      expect(accepted.role).toBe(role);
      return { id: invite.id, userId: accepted.user.id, token: (await auth.refreshToken(accepted.refreshToken)).accessToken };
    };
    const clerk = await joinTeam('cashier'), lead = await joinTeam('supervisor'), admin = await joinTeam('admin');
    await expect(roles.inviteMember(businessId, 'extra@example.test', 'supervisor', admin.userId)).rejects.toThrow();
    const product = await db.product.create({ data: { businessId, name: 'Kopi', price: 12000, unitCost: 6000, unitCostCurrencyCode: 'IDR' } });
    const open = '/pos/sessions/open';
    expect((await call(admin.token, open, {})).status).toBe(403);
    const mine = (await call(clerk.token, open, { cashierName: 'Pemilik' })).data;
    expect(mine).toMatchObject({ cashierId: clerk.userId, cashierName: 'cashier@example.test' });
    const other = (await call(lead.token, open, {})).data;
    for (const actor of [clerk, lead]) {
      expect((await call(actor.token, '/pos/costs')).status).toBe(403);
      expect((await call(actor.token, '/reports/opening-balances')).status).toBe(403);
      expect((await call(actor.token, '/pos/products/' + product.id + '/barcode', {})).status).toBe(403);
      expect((await call(actor.token, '/pos/products/search?q=Kopi')).data[0]).not.toHaveProperty('unitCost');
      expect((await call(actor.token, '/pos/sessions')).data.map((s: any) => s.cashierId)).toEqual([actor.userId]);
    }
    const url = '/pos/sessions/' + mine.id;
    const input = { requestId: randomUUID(), items: [{ productId: product.id, productName: 'Kopi', unitPrice: 12000 }] };
    expect((await call(clerk.token, url + '/drawer', {})).status).toBe(403);
    expect((await call(clerk.token, url + '/transactions', { ...input, items: [{ ...input.items[0], unitPrice: 1 }] })).status).toBe(400);
    expect((await call(clerk.token, url + '/transactions', { ...input, discount: 12000 })).status).toBe(400);
    const receipt = (await call(clerk.token, url + '/transactions', input)).data;
    expect(receipt.total).toBe(12000);
    expect(receipt.items[0]).not.toHaveProperty('costAmount');
    expect((await call(lead.token, url + '/transactions', input)).status).toBeGreaterThanOrEqual(400);
    expect((await call(lead.token, url + '/close', { closingCash: 0 })).status).toBeGreaterThanOrEqual(400);
    expect((await call(lead.token, '/pos/requests/' + input.requestId)).data.status).toBe('missing');
    const theirTicket = (await call(lead.token, '/pos/sessions/' + other.id + '/transactions', { ...input, requestId: randomUUID() })).data;
    expect((await call(clerk.token, '/pos/transactions/search?q=' + theirTicket.receiptNumber)).data).toEqual([]);
    expect((await call(clerk.token, '/pos/sessions/' + other.id + '/transactions')).data).toEqual([]);
    const adjust = '/pos/transactions/' + receipt.id + '/adjustments';
    expect((await call(clerk.token, adjust)).status).toBe(403);
    expect((await call(lead.token, adjust)).status).toBe(200);
    await roles.updateMemberRole(lead.id, businessId, 'cashier');
    expect((await call(lead.token, adjust)).status).toBe(403);
    await roles.removeMember(clerk.id, businessId);
    expect((await call(clerk.token, url + '/transactions', input)).status).toBe(401);
    expect((await call(owner.accessToken, url + '/close', { closingCash: 12000 })).data.expectedCash).toBe(12000);
  }, 30000);
});
