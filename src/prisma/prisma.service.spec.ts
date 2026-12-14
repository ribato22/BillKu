import { mkdtempSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { PrismaModule } from './prisma.module';
import { PrismaService, sqliteClientOptions } from './prisma.service';

describe('SQLite connection pool', () => {
  it('adds the API default while preserving relative paths, absolute paths and query options', () => {
    expect(sqliteClientOptions({}, 'file:./dev.db')).toEqual({ datasourceUrl: 'file:./dev.db?connection_limit=1' });
    const url = 'file:/data/archive #1.db?socket_timeout=8&';
    expect(sqliteClientOptions({ datasourceUrl: url, errorFormat: 'minimal' }, 'file:other.db')).toEqual({
      datasourceUrl: url + 'connection_limit=1', errorFormat: 'minimal',
    });
    const nested = { datasources: { db: { url: 'file:C:/BillKu/custom.db?socket_timeout=4' } } };
    expect(sqliteClientOptions(nested, 'file:other.db')).toEqual({
      datasources: { db: { url: 'file:C:/BillKu/custom.db?socket_timeout=4&connection_limit=1' } },
    });
    expect(nested.datasources.db.url).toBe('file:C:/BillKu/custom.db?socket_timeout=4');
  });

  it('retains explicit pool choices and leaves other database providers unchanged', () => {
    for (const url of ['file:./db?connection_limit=4&socket_timeout=12', 'postgresql://example/db?schema=public']) {
      const options = { datasources: { db: { url } } };
      expect(sqliteClientOptions(options, 'file:./fallback.db')).toBe(options);
      expect(sqliteClientOptions({}, url)).toEqual({});
    }
  });

  it('opens the same relative database as unmodified Prisma through normal Nest injection', async () => {
    const saved = process.env.DATABASE_URL;
    const filename = 'billku-pool-' + crypto.randomUUID() + '.db';
    const files = new Set<string>();
    const envUrl = 'file:./' + filename;
    process.env.DATABASE_URL = envUrl;
    const reference = new PrismaClient();
    const module = await Test.createTestingModule({ imports: [PrismaModule] }).compile();
    try {
      await module.init();
      const pathFor = async (client: PrismaClient) => {
        const [row] = await client.$queryRawUnsafe<{ file: string }[]>('PRAGMA database_list');
        expect(basename(row.file)).toBe(filename);
        files.add(row.file);
        return row.file;
      };
      expect(await pathFor(module.get(PrismaService))).toBe(await pathFor(reference));
      expect(process.env.DATABASE_URL).toBe(envUrl);
    } finally {
      await module.close();
      await reference.$disconnect();
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
      for (const file of files) rmSync(file, { force: true });
    }
  });

  it('queues concurrent transactions on the connection that owns a temporary SQLite table', async () => {
    const dir = mkdtempSync(resolve('node_modules', 'billku-sqlite-pool-'));
    const datasourceUrl = 'file:' + join(dir, 'contention.db').replace(/\\/g, '/');
    const client = new PrismaService({ datasourceUrl });
    try {
      // SQLite TEMP tables are connection-local. Every writer must reach this same table.
      await client.$executeRawUnsafe('CREATE TEMP TABLE queued_writes(value INTEGER NOT NULL)');
      await Promise.all([1, 2, 3, 4, 5, 6].map(value => client.$transaction(async tx => {
        await tx.$executeRaw`INSERT INTO queued_writes(value) VALUES (${value})`;
      })));
      expect(await client.$queryRawUnsafe('SELECT SUM(value) AS total FROM queued_writes')).toEqual([{ total: 21n }]);
    } finally {
      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
