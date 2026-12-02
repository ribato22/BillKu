import { JwtService } from '@nestjs/jwt';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { RolesService } from '../roles/roles.service';
import { EmailService } from '../email/email.service';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { RolesController } from '../roles/roles.controller';
import { AuditService } from '../audit/audit.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { getJwtSecret } from './session-token';
import * as cookieParser from 'cookie-parser';

describe('team invitations and business access', () => {
  let directory: string;
  let db: PrismaService;
  let auth: AuthService;
  let members: RolesService;
  let strategy: JwtStrategy;
  const jwt = new JwtService({ secret: getJwtSecret(), signOptions: { expiresIn: 900 } });
  const password = 'test-password-only';
  const token = (path: string) => new URLSearchParams(path.split('#')[1]).get('token')!;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-team-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', minorUnit: 0, symbol: 'Rp', symbolPosition: 'prefix' } });
    auth = new AuthService(db, jwt, {} as EmailService);
    members = new RolesService(db);
    strategy = new JwtStrategy(db);
  }, 30000);

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('accepts a reissued invitation, opens the owner archive and ends access on removal', async () => {
    const owner = await auth.register('owner@example.test', password, 'Toko pertama');
    const email = 'new@example.test';
    const first = await members.inviteMember(owner.business.id, email, 'staff', owner.user.id);
    const second = await members.inviteMember(owner.business.id, email, 'staff', owner.user.id);
    expect(second.id).toBe(first.id);
    expect((await members.listMembers(owner.business.id)).find(m => m.id === first.id)).toMatchObject({ status: 'pending' });
    await expect(auth.acceptInvite(token(first.invitePath), email, password)).rejects.toThrow();
    await expect(auth.acceptInvite(token(second.invitePath), 'different@example.test', password)).rejects.toThrow();
    const session = await auth.acceptInvite(token(second.invitePath), email, password);
    expect(session).toMatchObject({ role: 'staff', business: { id: owner.business.id } });
    await expect(auth.acceptInvite(token(second.invitePath), email, password)).rejects.toThrow();
    const regular = await auth.login(email.toUpperCase(), password);
    const principal = await strategy.validate(jwt.verify(regular.accessToken));
    expect(principal).toMatchObject({ businessId: owner.business.id, role: 'staff' });
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const customer = await db.customer.create({ data: { businessId: owner.business.id, name: 'Pelanggan A' } });
    const archive = await invoices.create(owner.business.id, { customerId: customer.id, issueDate: '2026-12-01', dueDate: '2026-12-15',
      items: [{ description: 'Barang', qty: 1, unitPrice: 10000 }] });
    expect((await invoices.findAll(principal.businessId)).data.map(i => i.id)).toContain(archive.id);
    await members.removeMember(first.id, owner.business.id);
    await expect(strategy.validate(jwt.verify(regular.accessToken))).rejects.toThrow();
    await expect(auth.refreshToken(regular.refreshToken)).rejects.toThrow();
    const next = await members.inviteMember(owner.business.id, email, 'staff', owner.user.id);
    await auth.acceptInvite(token(next.invitePath), email, password);
    await expect(strategy.validate(jwt.verify(regular.accessToken))).rejects.toThrow();
    await expect(auth.refreshToken(regular.refreshToken)).rejects.toThrow();
  });

  it('requires existing credentials, switches workspaces and refreshes in the selected business', async () => {
    const inviter = await auth.register('merchant@example.test', password, 'Toko kedua');
    const email = 'existing@example.test';
    const existing = await auth.register(email, password, 'Toko sendiri');
    const invite = await members.inviteMember(inviter.business.id, email, 'admin', inviter.user.id);
    await expect(auth.switchBusiness(existing.user.id, inviter.business.id)).rejects.toThrow();
    await expect(auth.acceptInvite(token(invite.invitePath), email, 'different-password')).rejects.toThrow();
    const accepted = await auth.acceptInvite(token(invite.invitePath), email, password);
    expect(accepted.memberships).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: existing.business.id, role: 'owner' }), expect.objectContaining({ id: inviter.business.id, role: 'admin' }),
    ]));
    expect((await auth.getMe(existing.user.id, inviter.business.id)).role).toBe('admin');
    const subordinate = await members.inviteMember(inviter.business.id, 'junior@example.test', 'staff', existing.user.id);
    expect(subordinate.role).toBe('staff');
    await expect(members.inviteMember(inviter.business.id, 'peer@example.test', 'admin', existing.user.id)).rejects.toThrow();
    await expect(auth.register(email.toUpperCase(), password, 'Duplikat')).rejects.toThrow();
    const switched = await auth.switchBusiness(existing.user.id, inviter.business.id);
    const refreshed = await auth.refreshToken(switched.refreshToken);
    expect(await strategy.validate(jwt.verify(refreshed.accessToken))).toMatchObject({ businessId: inviter.business.id, role: 'admin' });
    await members.updateMemberRole(invite.id, inviter.business.id, 'staff');
    expect(await strategy.validate(jwt.verify(refreshed.accessToken))).toMatchObject({ role: 'staff' });
    expect((await auth.switchBusiness(existing.user.id, existing.business.id)).role).toBe('owner');
  });

  it('can reissue a legacy invitation and never lists expired or pending invitations as active memberships', async () => {
    const owner = await auth.register('legacy-owner@example.test', password, 'Toko lama');
    const email = 'legacy-staff@example.test';
    const user = await db.user.create({ data: { email, passwordHash: 'unusable', needsInvitePassword: true } });
    const prior = await db.businessMember.create({ data: { businessId: owner.business.id, userId: user.id, role: 'staff' } });
    const pending = await members.inviteMember(owner.business.id, email, 'staff', owner.user.id);
    expect(pending.id).toBe(prior.id);
    await db.businessMember.update({ where: { id: prior.id }, data: { inviteExpiresAt: new Date(0) } });
    await expect(auth.acceptInvite(token(pending.invitePath), email, password)).rejects.toThrow();
    const replacement = await members.inviteMember(owner.business.id, email, 'staff', owner.user.id);
    expect((await auth.acceptInvite(token(replacement.invitePath), email, password)).role).toBe('staff');
    const ownerRow = (await members.listMembers(owner.business.id)).find(m => m.user.id === owner.user.id)!;
    await expect(members.removeMember(ownerRow.id, owner.business.id)).rejects.toThrow();
    await expect(members.updateMemberRole(ownerRow.id, owner.business.id, 'staff')).rejects.toThrow();
  });

  it('switches an invited owner into the merchant workspace over HTTP and renews its refresh cookie', async () => {
    const module = await Test.createTestingModule({
      controllers: [AuthController, RolesController],
      providers: [JwtAuthGuard, { provide: AuthService, useValue: auth }, { provide: RolesService, useValue: members },
        { provide: AuditService, useValue: new AuditService(db) }],
    }).compile();
    const app = module.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    try {
      const origin = await app.getUrl();
      const call = (path: string, body?: object, bearer?: string, cookie?: string) => fetch(origin + path, {
        method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
          ...(bearer && { Authorization: 'Bearer ' + bearer }), ...(cookie && { Cookie: cookie }) },
        body: body && JSON.stringify(body),
      });
      const merchant = await (await call('/auth/register', { email: 'http-owner@example.test', password, businessName: 'Merchant HTTP' })).json();
      const email = 'http-user@example.test';
      const existing = await (await call('/auth/register', { email, password, businessName: 'Workspace awal' })).json();
      const invitation = await call('/team/invite', { email, role: 'staff' }, merchant.data.accessToken);
      expect(invitation.status).toBe(201);
      const pending = (await invitation.json()).data;
      const accepted = await call('/auth/accept-invite', { email, password, token: token(pending.invitePath) });
      expect(accepted.status).toBe(200);
      const login = (await (await call('/auth/login', { email, password })).json()).data;
      expect(login.business.id).toBe(existing.data.business.id);
      const changed = await call('/auth/switch-business', { businessId: merchant.data.business.id }, login.accessToken);
      expect(changed.status).toBe(200);
      expect(changed.headers.get('set-cookie')).toContain('HttpOnly');
      const cookie = changed.headers.get('set-cookie')!.split(';')[0];
      const renewed = await call('/auth/refresh', {}, undefined, cookie);
      expect(renewed.status).toBe(200);
      const current = await call('/auth/me', undefined, (await renewed.json()).data.accessToken);
      expect(current.status).toBe(200);
      expect((await current.json()).data).toMatchObject({ business: { id: merchant.data.business.id }, role: 'staff' });
    } finally {
      await app.close();
    }
  });
});
