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
import { ProductsModule } from './products.module';

describe('stock request recovery over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  let businessId: string, owner: string, otherOwner: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-stock-requests-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    async function shop(name: string) {
      const row = await db.business.create({ data: { name, user: {
        create: { email: name + '@example.test', passwordHash: 'fixture' },
      } } });
      return { id: row.id, token: jwt.sign({ sub: row.userId, businessId: row.id, sessionVersion: 0, type: 'access' }) };
    }
    ({ id: businessId, token: owner } = await shop('Kedai'));
    otherOwner = (await shop('Other')).token;
    const module = await Test.createTestingModule({ imports: [PrismaModule, ProductsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl() + '/products';
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function call(path: string, method = 'GET', data?: object, token = owner) {
    const res = await fetch(origin + path, { method, headers: {
      'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }),
    }, body: data && JSON.stringify(data) });
    return { status: res.status, cache: res.headers.get('cache-control'), data: (await res.json()).data };
  }
  async function product() {
    const result = await call('', 'POST', { name: 'Kopi', price: 4000, trackStock: true, currentStock: 10, unitCost: 1500 });
    expect(result.status).toBe(201);
    return result.data.id as string;
  }
  const path = (id: string, key: string) => '/' + id + '/stock-requests/' + key;

  it('reads the original adjustment and zero-delta count after later changes without altering stock, cost or history', async () => {
    const id = await product();
    const add = { expectedStock: 10, adjustment: 3, reason: 'Sampel', requestId: randomUUID() };
    const count = { expectedStock: 13, actualStock: 13, reason: 'Hitung fisik', requestId: randomUUID() };
    const adjust = '/' + id + '/adjust-stock';
    expect((await call(adjust, 'POST', add)).status).toBe(201);
    expect((await call('/' + id + '/stock-count', 'POST', count)).status).toBe(201);
    expect((await call(adjust, 'POST', { expectedStock: 13, adjustment: -2, requestId: randomUUID() })).status).toBe(201);
    const snapshot = () => Promise.all([
      db.product.findUniqueOrThrow({ where: { id } }),
      db.stockMovement.findMany({ where: { businessId, productId: id }, orderBy: { id: 'asc' } }),
      db.auditLog.count({ where: { businessId, resource: 'product', resourceId: id } }),
    ]);
    const before = await snapshot();
    expect(before[0]).toMatchObject({ currentStock: 11, unitCost: 1500n, stockValue: '16500' });
    expect(before[1]).toHaveLength(4);
    for (const key of [add.requestId, add.requestId.toUpperCase()]) {
      expect(await call(path(id, key))).toEqual({ status: 200, cache: 'private, no-store', data: {
        status: 'saved', productId: id, kind: 'adjustment', previousStock: 10, delta: 3, currentStock: 13,
      } });
    }
    expect((await call(path(id, count.requestId))).data).toEqual({
      status: 'saved', productId: id, kind: 'count', previousStock: 13, delta: 0, currentStock: 13,
    });
    expect((await call(adjust, 'POST', add)).status).toBe(201);
    expect(await snapshot()).toEqual(before);
  });

  it('distinguishes unsent and deleted requests, including deleted items with existing stock history', async () => {
    const id = await product(), key = randomUUID();
    expect((await call(path(id, key))).data).toEqual({ status: 'missing', productId: id });
    expect((await call('/' + id + '/adjust-stock', 'POST', { adjustment: -1, requestId: key })).status).toBe(201);
    expect((await call('/' + id, 'DELETE')).status).toBe(200);
    expect((await call(path(id, key))).data).toEqual({ status: 'deleted', productId: id });
    expect((await call(path(id, randomUUID()))).data).toEqual({ status: 'deleted', productId: id });
  });

  it('scopes status to a product, business, owner and actor, and requires a v4 UUID', async () => {
    const id = await product(), key = randomUUID();
    expect((await call('/' + id + '/adjust-stock', 'POST', { adjustment: 2, requestId: key })).status).toBe(201);
    for (const invalid of ['invalid', 'de305d54-75b4-131b-adb2-eb6b9e546014']) {
      expect((await call(path(id, invalid))).status).toBe(400);
    }
    expect((await call(path(id, key), 'GET', undefined, '')).status).toBe(401);
    for (const role of ['admin', 'staff'] as const) {
      const membership = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
        role, acceptedAt: new Date(), user: { create: { email: role + '@example.test', passwordHash: 'fixture' } } } });
      const token = jwt.sign({ sub: membership.userId, businessId, membershipId: membership.id, sessionVersion: 0, type: 'access' });
      expect((await call(path(id, key), 'GET', undefined, token)).status).toBe(403);
    }
    expect((await call(path(id, key), 'GET', undefined, otherOwner)).data).toEqual({ status: 'deleted', productId: id });
    expect((await call(path(await product(), key))).status).toBe(409);
    await db.stockMovement.updateMany({ where: { businessId, sourceId: key }, data: { actorId: 'previous-owner' } });
    expect((await call(path(id, key))).status).toBe(409);
  });
});
