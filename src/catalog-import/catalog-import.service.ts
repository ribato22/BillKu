import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { CurrentUserData } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { Catalog, CatalogCurrency, CatalogRow, parseCatalogRow, readCatalogCsv, recoveryCell, setRowStatus } from './catalog-csv';

export type ImportInput = { csv: string; currencyCode?: string; currencyMinorUnit?: number };
type Identity = { primary: string; record: string[]; match: string[] };
type Contact = { name: string; email?: string | null; phone?: string | null };

function identity(kind: Catalog, input: Contact): Identity {
  const name = 'name:' + input.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  if (kind === 'product') return { primary: name, record: [name], match: [name] };
  const contacts: string[] = [];
  if (input.email?.trim()) contacts.push('email:' + input.email.trim().toLowerCase());
  if (input.phone?.trim()) {
    const digits = input.phone.replace(/\D/g, '').replace(/^08/, '628');
    if (digits) contacts.push('phone:' + digits);
  }
  const withoutContact = 'no-contact:' + name;
  return contacts.length
    ? { primary: contacts[0], record: [name, ...contacts], match: [withoutContact, ...contacts] }
    : { primary: name, record: [name, withoutContact], match: [name] };
}

function importId(kind: Catalog, businessId: string, primary: string) {
  // RFC 9562 UUIDv8: 122 bits from a namespace-specific SHA-256 digest.
  const bytes = createHash('sha256').update(JSON.stringify(['billku-catalog-csv', kind, businessId, primary])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

async function existingKeys(tx: Prisma.TransactionClient, kind: Catalog, businessId: string, wanted: Set<string>) {
  const found = new Set<string>();
  if (!wanted.size) return found;
  // Name case/whitespace and phone formatting are normalized identically for manual and imported records.
  // Scan only this business in bounded pages and retain only keys present in the current import.
  let cursor: string | undefined;
  do {
    const page = { take: 500, orderBy: { id: 'asc' as const }, ...(cursor && { cursor: { id: cursor }, skip: 1 }) };
    const records: (Contact & { id: string })[] = kind === 'customer'
      ? await tx.customer.findMany({ where: { businessId, deletedAt: null }, ...page, select: { id: true, name: true, email: true, phone: true } })
      : await tx.product.findMany({ where: { businessId }, ...page, select: { id: true, name: true } });
    for (const record of records) {
      for (const key of identity(kind, record).record) if (wanted.has(key)) found.add(key);
    }
    cursor = records.length === page.take ? records[records.length - 1].id : undefined;
  } while (cursor && found.size < wanted.size);
  return found;
}

@Injectable()
export class CatalogImportService {
  constructor(private readonly db: PrismaService) {}

  async run(kind: Catalog, user: CurrentUserData, input: ImportInput, confirm: boolean, legacy = false) {
    const { header, entries } = readCatalogCsv(input?.csv, kind, user.role === 'owner', legacy);
    const { businessId } = user;
    return this.db.$transaction(async tx => {
      let currency: CatalogCurrency | undefined;
      if (kind === 'product') {
        const business = await tx.business.findUniqueOrThrow({ where: { id: businessId },
          select: { defaultCurrency: { select: { code: true, minorUnit: true } } } });
        currency = business.defaultCurrency;
        if (confirm && (typeof input.currencyCode !== 'string' || !Number.isInteger(input.currencyMinorUnit))) {
          throw new BadRequestException('Sertakan mata uang dan presisi dari pratinjau produk.');
        }
        if (confirm && (input.currencyCode !== currency.code || input.currencyMinorUnit !== currency.minorUnit)) {
          throw new ConflictException('Mata uang usaha berubah. Buka kembali pratinjau sebelum menyimpan.');
        }
      }
      const rows = entries.map(record => {
        const row = parseCatalogRow(record, currency);
        if (!legacy && row.status === 'invalid') {
          row.correction = { sourceRow: record.sourceRow, cells: record.cells.map(recoveryCell) };
        }
        return row;
      });
      const candidates = rows.filter(row => row.details).map(row => {
        const keys = identity(kind, { name: row.name, ...row.details });
        return { row, keys, id: importId(kind, businessId, keys.primary) };
      });
      const known = await existingKeys(tx, kind, businessId, new Set(candidates.flatMap(c => c.keys.match)));
      // Creation receipts survive manual edits and removals, so replaying an old file cannot resurrect a record.
      const receipts = candidates.length ? await tx.auditLog.findMany({
        where: { businessId, resource: kind, action: 'create', id: { in: candidates.map(c => c.id) } }, select: { id: true },
      }) : [];
      const reserved = new Set(receipts.map(receipt => receipt.id));
      const seen = new Set<string>();
      const inserts: { row: CatalogRow; id: string }[] = [];
      for (const { row, id, keys } of candidates) {
        if (reserved.has(id) || keys.match.some(key => known.has(key))) setRowStatus(row, 'duplicate', 'existing');
        else if (keys.match.some(key => seen.has(key))) setRowStatus(row, 'duplicate', 'repeated');
        else if (confirm) {
          inserts.push({ row, id });
          setRowStatus(row, 'imported', 'imported');
        }
        // A skipped row must never reserve an unrelated contact of another valid customer in this file.
        if (row.status === 'ready' || row.status === 'imported') {
          for (const key of keys.record) seen.add(key);
        }
      }
      if (inserts.length) {
        if (currency) {
          const { code } = currency;
          await tx.product.createMany({ data: inserts.map(({ row, id }) => {
            const { price, unit, unitCost } = row.details!;
            return { id, businessId, name: row.name, price: BigInt(price!), unit,
              ...(unitCost !== undefined && { unitCost: BigInt(unitCost), unitCostCurrencyCode: code }) };
          }) });
        } else {
          await tx.customer.createMany({ data: inserts.map(({ row, id }) => {
            const { email, phone, address, npwp } = row.details!;
            return { id, businessId, name: row.name, email, phone, address, npwp };
          }) });
        }
        await tx.auditLog.createMany({ data: inserts.map(({ row, id }) => ({
          id, businessId, userId: user.userId, resource: kind, action: 'create', resourceId: id,
          changes: JSON.stringify({ source: 'csv', name: row.name }),
        })) });
      }
      const summary = { ready: 0, duplicate: 0, invalid: 0, imported: 0 };
      for (const row of rows) summary[row.status]++;
      return { rows, summary, ...(summary.invalid && !legacy ? { correctionColumns: header } : {}),
        ...(currency && { currencyCode: currency.code, currencyMinorUnit: currency.minorUnit }) };
    }, { maxWait: 15000, timeout: 20000 });
  }
}
