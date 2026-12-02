import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { getJwtSecret, JwtPayload } from './session-token';
import { JwtStrategy } from './jwt.strategy';

describe('account recovery', () => {
  const recipient = 'owner@example.test';
  const send = jest.fn<Promise<boolean>, [string, string]>();
  const configured = jest.fn<boolean, []>();
  const jwt = new JwtService({ secret: 'recovery-suite-only', signOptions: { expiresIn: 900 } });
  let directory: string;
  let db: PrismaService;
  let auth: AuthService;
  let strategy: JwtStrategy;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-recovery-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl },
      stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: {
      code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix',
    } });
    const module = await Test.createTestingModule({
      providers: [AuthService, JwtStrategy, { provide: PrismaService, useValue: db },
        { provide: JwtService, useValue: jwt },
        { provide: EmailService, useValue: { sendPasswordResetEmail: send, isPasswordRecoveryConfigured: configured } }],
    }).compile();
    auth = module.get(AuthService);
    strategy = module.get(JwtStrategy);
  }, 30000);

  beforeEach(async () => {
    await db.user.deleteMany();
    send.mockReset().mockResolvedValue(true);
    configured.mockReset().mockReturnValue(true);
  });

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('delivers recovery to the mailbox and returns the same acknowledgement for any email', async () => {
    await auth.register(recipient, 'first-password', 'Usaha Uji');
    const known = await auth.forgotPassword(recipient);
    const unknown = await auth.forgotPassword('unknown@example.test');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(recipient, expect.any(String));
    expect(Object.keys(known)).toEqual(['message']);
    expect(unknown).toEqual(known);
    await auth.forgotPassword(recipient);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable for every address without issuing tokens when recovery is disabled', async () => {
    await auth.register(recipient, 'first-password', 'Usaha Uji');
    configured.mockReturnValue(false);
    expect(auth.passwordRecoveryAvailable()).toBe(false);
    for (const email of [recipient, 'unknown@example.test']) {
      await expect(auth.forgotPassword(email)).rejects.toMatchObject({
        status: 503, response: { code: 'RECOVERY_UNAVAILABLE' },
      });
    }
    const owner = await db.user.findUniqueOrThrow({ where: { email: recipient } });
    expect(owner.passwordResetTokenHash).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('consumes a delivered link once and starts a fresh session with the new password', async () => {
    const initial = await auth.register(recipient, 'first-password', 'Usaha Uji');
    await auth.forgotPassword(recipient);
    const token = send.mock.calls[0]?.[1];
    expect(token).toBeDefined();
    const attempts = await Promise.allSettled([
      auth.resetPassword(token, 'second-password'),
      auth.resetPassword(token, 'second-password'),
    ]);
    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);
    await expect(auth.refreshToken(initial.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate(jwt.verify<JwtPayload>(initial.accessToken))).rejects.toBeInstanceOf(UnauthorizedException);
    const login = await auth.login(recipient, 'second-password');
    const refreshed = await auth.refreshToken(login.refreshToken);
    await expect(strategy.validate(jwt.verify<JwtPayload>(refreshed.accessToken))).resolves.toMatchObject({ email: recipient });
  });

  it('expires the link and accepts a new request after the waiting period', async () => {
    await auth.register(recipient, 'first-password', 'Usaha Uji');
    await auth.forgotPassword(recipient);
    const original = send.mock.calls[0][1];
    const stored = await db.user.findUniqueOrThrow({ where: { email: recipient } });
    expect(stored.passwordResetTokenHash).not.toBe(original);
    expect(stored.passwordResetExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(stored.passwordResetExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);
    await db.user.update({ where: { email: recipient }, data: { passwordResetExpiresAt: new Date(0) } });
    await expect(auth.resetPassword(original, 'second-password')).rejects.toBeInstanceOf(UnauthorizedException);
    await auth.forgotPassword(recipient);
    const replacement = send.mock.calls[1][1];
    await expect(auth.resetPassword(replacement, 'second-password')).resolves.toBeDefined();
  });

  it('preserves existing sessions until the account password changes and cancels pending recovery', async () => {
    const account = await auth.register(recipient, 'first-password', 'Usaha Uji');
    const legacy = { sub: account.user.id, email: recipient, businessId: account.business.id };
    const access = jwt.verify<JwtPayload>(jwt.sign(legacy, { expiresIn: 900 }));
    const refresh = jwt.sign(legacy, { expiresIn: 604800 });
    await expect(strategy.validate(access)).resolves.toMatchObject({ email: recipient });
    await expect(auth.refreshToken(refresh)).resolves.toHaveProperty('accessToken');
    await auth.forgotPassword(recipient);
    await auth.changePassword(account.user.id, 'first-password', 'new-password');
    await expect(auth.resetPassword(send.mock.calls[0][1], 'other-password')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate(access)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(auth.refreshToken(refresh)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('requires a configured production signing secret even if the setting contains whitespace', () => {
    const environment = { ...process.env };
    jest.replaceProperty(process, 'env', { ...environment, NODE_ENV: 'production', JWT_SECRET: '  ' });
    try {
      expect(() => getJwtSecret()).toThrow('JWT_SECRET');
    } finally {
      jest.restoreAllMocks();
    }
  });
});
