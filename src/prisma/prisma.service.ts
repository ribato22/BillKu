import { Injectable, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

export function sqliteClientOptions(options: Prisma.PrismaClientOptions, envUrl = process.env.DATABASE_URL): Prisma.PrismaClientOptions {
  const url = options.datasourceUrl ?? options.datasources?.db?.url ?? envUrl;
  if (!url?.startsWith('file:') || options.adapter) return options;

  // Prisma's file: paths can be relative and contain literal spaces or '#'.
  const queryStart = url.indexOf('?');
  const params = new URLSearchParams(queryStart < 0 ? '' : url.slice(queryStart + 1));
  if (params.has('connection_limit')) return options;

  // SQLite serializes writers. Queue them on one connection in this API process.
  const separator = queryStart < 0 ? '?' : /[?&]$/.test(url) ? '' : '&';
  const pooledUrl = url + separator + 'connection_limit=1';
  if (options.datasources) {
    return { ...options, datasources: { ...options.datasources, db: { ...options.datasources.db, url: pooledUrl } } };
  }
  return { ...options, datasourceUrl: pooledUrl };
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(@Optional() options: Prisma.PrismaClientOptions = {}) {
    super(sqliteClientOptions(options));
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
