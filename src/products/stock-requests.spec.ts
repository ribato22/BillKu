import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from './products.module';
import { ProductsService } from './products.service';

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
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } }));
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
    const body = await res.json();
    return { status: res.status, cache: res.headers.get('cache-control'), data: body.data,
      ...(body.code && { code: body.code }), ...(body.meta && { meta: body.meta }) };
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
    expect((await call('/' + id, 'DELETE')).status).toBe(409);
    // A deletion committed by an older server may still have a pending lookup.
    await db.product.delete({ where: { id } });
    expect((await call(path(id, key))).data).toEqual({ status: 'deleted', productId: id });
    expect((await call(path(id, randomUUID()))).data).toEqual({ status: 'deleted', productId: id });
  });

  it('archives and restores once without losing inventory, a recovered count or the original card', async () => {
    const id = await product(), key = randomUUID();
    const setArchive = (archived: boolean) => call('/' + id + '/archive', 'PATCH', { archived });
    const archived = await setArchive(true);
    expect(archived).toMatchObject({ status: 200, data: { id, archivedAt: expect.any(String),
      trackStock: true, currentStock: 10, unitCost: 1500, stockValue: '15000' } });
    expect((await setArchive(true)).data).toEqual(archived.data);
    expect((await call('?search=Kopi')).data).not.toContainEqual(expect.objectContaining({ id }));
    expect((await call('?includeArchived=true&search=Kopi')).data)
      .toContainEqual(expect.objectContaining({ id, deletionBlocked: true }));
    expect((await call('/' + id)).data).toEqual(expect.objectContaining({ id, archivedAt: archived.data.archivedAt }));
    const body = { expectedStock: 10, actualStock: 8, reason: 'Opname', requestId: key };
    expect((await call('/' + id + '/stock-count', 'POST', body)).status).toBe(201);
    expect((await call(path(id, key))).data).toMatchObject({ status: 'saved', previousStock: 10, currentStock: 8 });
    expect((await call('/' + id + '/stock-count', 'POST', body)).status).toBe(201);
    expect((await call('/' + id + '/stock-card')).data.entries.map((row: { kind: string }) => row.kind))
      .toEqual(['count', 'opening']);
    expect((await setArchive(false)).data).toMatchObject({ id, archivedAt: null, currentStock: 8, stockValue: '12000' });
    expect((await setArchive(false)).status).toBe(200);
    expect((await call('?search=Kopi')).data).toContainEqual(expect.objectContaining({ id }));
    for (const action of ['archive', 'restore']) {
      expect(await db.auditLog.count({ where: { businessId, resource: 'product', resourceId: id, action } })).toBe(1);
    }
  });

  it('keeps active stock and depleted cards intact while allowing deletion of an unused product', async () => {
    const id = await product();
    const protect = async () => {
      expect(await call('/' + id, 'PATCH', { trackStock: false })).toMatchObject({ status: 409, code: 'PRODUCT_IN_USE' });
      expect(await call('/' + id, 'DELETE')).toMatchObject({ status: 409, code: 'PRODUCT_IN_USE' });
    };
    await protect();
    expect((await call('/' + id + '/adjust-stock', 'POST', { adjustment: -10, requestId: randomUUID() })).status).toBe(201);
    await protect();
    const unused = (await call('', 'POST', { name: 'Unused', price: 0 })).data.id;
    expect((await call('/' + unused + '/archive', 'PATCH', { archived: true })).status).toBe(200);
    expect((await call('/' + unused, 'DELETE')).status).toBe(409);
    expect((await call('/' + unused + '/archive', 'PATCH', { archived: false })).status).toBe(200);
    expect((await call('/' + unused, 'DELETE')).status).toBe(200);
  });

  it('keeps invoice references even without stock and excludes archived rows before pagination', async () => {
    const add = (name: string) => call('', 'POST', { name, price: 10, trackStock: true });
    const { data: { id } } = await add('Batik 1');
    const other = (await add('Batik 2')).data.id;
    const list = '?search=Batik&page=1&pageSize=1';
    expect(await call(list)).toMatchObject({ data: [{ id, deletionBlocked: false }], meta: { total: 2 } });
    const customer = await db.customer.create({ data: { name: 'Customer', businessId } });
    const invoice = await db.invoice.create({ data: {
      businessId, customerId: customer.id, publicId: randomUUID(), invoiceNumber: 'INV-1', status: 'draft', issueDate: new Date(),
      dueDate: new Date(), currencyCode: 'IDR', currencyMinorUnit: 0,
      items: { create: { description: 'Batik', productId: id } },
    } });
    expect((await call('/' + id)).data.deletionBlocked).toBe(true);
    expect((await call('/' + id, 'DELETE')).status).toBe(409);
    expect((await call('/' + id, 'PATCH', { trackStock: false })).status).toBe(409);
    expect((await call('/' + id + '/archive', 'PATCH', { archived: true })).status).toBe(200);
    expect(await call(list)).toMatchObject({ data: [{ id: other }], meta: { total: 1 } });
    expect(await call(list + '&includeArchived=true')).toMatchObject({ data: [{ id }], meta: { total: 2 } });
    expect(await db.invoiceItem.findFirst({ where: { invoiceId: invoice.id } })).toMatchObject({ productId: id });
  });

  it('rolls an archive back if the audit entry cannot be saved', async () => {
    const id = await product();
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const audit = new AuditService(db);
    jest.spyOn(audit, 'log').mockRejectedValueOnce(new Error('Audit failed'));
    await expect(new ProductsService(db, audit).setArchived(businessId, id, userId, true)).rejects.toThrow('Audit failed');
    expect((await call('/' + id)).data.archivedAt).toBeNull();
  });

  it('requires an explicit owner decision on the correct business for archive changes', async () => {
    const id = await product(), url = '/' + id + '/archive';
    expect((await call(url, 'PATCH', { archived: true }, '')).status).toBe(401);
    expect((await call(url, 'PATCH', { archived: true }, otherOwner)).status).toBe(404);
    for (const data of [{}, { archived: 'false' }, { archived: 1 }, { archived: null }]) {
      expect((await call(url, 'PATCH', data)).status).toBe(400);
    }
    expect((await call('/' + id, 'PATCH', { archivedAt: new Date().toISOString() })).status).toBe(400);
    const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
      role: 'admin', acceptedAt: new Date(), user: { create: { email: 'catalog@example.test', passwordHash: 'fixture' } } } });
    const token = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, sessionVersion: 0, type: 'access' });
    expect((await call(url, 'PATCH', { archived: true }, token)).status).toBe(403);
    expect((await call(url, 'PATCH', { archived: true })).status).toBe(200);
    const row = (await call('?includeArchived=true', 'GET', undefined, token)).data.find((p: { id: string }) => p.id === id);
    expect(row).toMatchObject({ id, archivedAt: expect.any(String) });
    expect(row).not.toHaveProperty('unitCost');
    expect(row).not.toHaveProperty('stockValue');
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
