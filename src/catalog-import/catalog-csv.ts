import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { isEmail } from 'class-validator';
import { readCsvTable } from '../common/csv-table';

export type Catalog = 'customer' | 'product';
export type CatalogCurrency = { code: string; minorUnit: number };
export type ImportDetails = {
  email?: string; phone?: string; address?: string; npwp?: string;
  price?: number; unit?: string; unitCost?: number;
};
const messages = {
  ready: 'Siap diimpor.',
  imported: 'Berhasil diimpor.',
  existing: 'Data sudah ada dalam katalog atau pernah diimpor.',
  repeated: 'Data sudah muncul di berkas ini.',
  columnCount: 'Jumlah kolom tidak sesuai dengan header.',
  invalidName: 'Nama wajib diisi, maksimal 100 karakter.',
  invalidEmail: 'Alamat email tidak sah.',
  invalidPhone: 'Gunakan nomor telepon dengan 3–15 digit, maksimal 20 karakter.',
  invalidAddress: 'Alamat terlalu panjang, maksimal 200 karakter.',
  invalidNpwp: 'NPWP terlalu panjang, maksimal 30 karakter.',
  invalidUnit: 'Satuan terlalu panjang, maksimal 20 karakter.',
  invalidCurrency: 'Mata uang harus sama dengan mata uang usaha.',
  invalidPrice: 'Harga tidak sah. Gunakan angka tanpa pemisah ribuan dengan presisi mata uang usaha.',
  invalidUnitCost: 'Harga perolehan tidak sah. Gunakan angka tanpa pemisah ribuan dengan presisi mata uang usaha.',
} as const;
export type Reason = keyof typeof messages;
export type RowStatus = 'ready' | 'duplicate' | 'invalid' | 'imported';
export type CatalogRow = {
  row: number; name: string; status: RowStatus; reason: Reason; message: string; details?: ImportDetails;
  correction?: { sourceRow: number; cells: string[] };
};

const customerFields: Record<string, string> = {
  name: 'name', nama: 'name', email: 'email', phone: 'phone', telepon: 'phone',
  hp: 'phone', no_hp: 'phone', address: 'address', alamat: 'address', npwp: 'npwp',
};
const productFields: Record<string, string> = {
  name: 'name', nama: 'name', price: 'price', harga: 'price', unit: 'unit', satuan: 'unit',
  currencycode: 'currencyCode', mata_uang: 'currencyCode', unitcost: 'unitCost', harga_perolehan: 'unitCost',
};

export function readCatalogCsv(csv: string, kind: Catalog, owner: boolean, legacy = false) {
  const rowNumbers: number[] = [];
  // Recovery files add spreadsheet escaping and up to 200 explanations to the original 60k of data.
  const [columns, ...records] = readCsvTable(csv, undefined, { maxChars: 180000, rowNumbers, preserveCellText: true });
  if (!columns || !records.length) throw new BadRequestException('Sertakan header dan minimal satu baris data.');
  const recovery = !legacy && (
    (columns[0].trim().toLowerCase() === 'baris asal' && columns[1]?.trim().toLowerCase() === 'alasan perbaikan') ||
    (columns[0].trim().toLowerCase() === 'source row' && columns[1]?.trim().toLowerCase() === 'correction reason')
  );
  const sizeError = () => new BadRequestException('Maksimal 60.000 karakter data katalog per berkas.');
  if (!recovery && csv.length > 60000) throw sizeError();
  const header = recovery ? columns.slice(2) : columns;
  const aliases = kind === 'customer' ? customerFields : productFields;
  const fields = header.map(label => {
    const key = label.trim().toLowerCase();
    if (Object.hasOwn(aliases, key)) return aliases[key];
    if (legacy) return '';
    throw new BadRequestException('Kolom CSV tidak dikenal: ' + label);
  });
  const selected = fields.filter(Boolean);
  if (new Set(selected).size !== selected.length) throw new BadRequestException('Header memuat kolom yang berulang.');
  if (!fields.includes('name')) throw new BadRequestException('CSV memerlukan kolom name atau nama.');
  if (kind === 'product' && !fields.includes('price')) throw new BadRequestException('CSV produk memerlukan kolom price atau harga.');
  if (!owner && fields.includes('unitCost')) throw new ForbiddenException('Hanya pemilik yang dapat mengimpor harga perolehan.');
  let dataLength = header.join(',').length;
  const entries = records.map((record, index) => {
    const row = legacy ? index + 2 : rowNumbers[index + 1];
    const cells = recovery ? record.slice(2).map(decodeRecoveryCell) : record;
    dataLength += 1 + cells.join(',').length;
    if (recovery && dataLength > 60000) throw sizeError();
    const source = recovery && /^\d{1,5}$/.test(record[0]) ? Number(record[0]) : row;
    return {
      row, sourceRow: source >= 2 ? source : row, cells, widthMatches: legacy || cells.length === fields.length,
      values: Object.fromEntries(fields.flatMap((field, i) => field ? [[field, cells[i]?.trim() || '']] : [])) as Record<string, string>,
    };
  });
  return { header, entries };
}
type InputRecord = ReturnType<typeof readCatalogCsv>['entries'][number];

// Preserve literal text, formula-like prefixes, leading zeroes and long identifiers in spreadsheets.
const spreadsheetText = /^(?:[\t\r\n]|\s*['=+@\-＝＋＠－]|\s*(?:0\d|\d{15,}))/u;
export function recoveryCell(value: string) {
  return spreadsheetText.test(value) ? "'" + value : value;
}
function decodeRecoveryCell(value: string) {
  return value.startsWith("'") && spreadsheetText.test(value.slice(1)) ? value.slice(1) : value;
}

// Convert major units directly from decimal digits so no floating-point rounding precedes validation.
function minorAmount(input: string, precision: number): number | undefined {
  if (!Number.isInteger(precision) || precision < 0 || precision > 15) return;
  const parts = /^(\d{1,16})(?:\.(\d+))?$/.exec(input);
  if (!parts || (parts[2]?.length ?? 0) > precision) return;
  const minor = BigInt(parts[1] + (parts[2] ?? '').padEnd(precision, '0'));
  if (minor <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(minor);
}

export function setRowStatus(row: CatalogRow, status: RowStatus, reason: Reason): CatalogRow {
  row.status = status;
  row.reason = reason;
  row.message = messages[reason];
  return row;
}

export function parseCatalogRow(record: InputRecord, currency?: CatalogCurrency): CatalogRow {
  const { row, values: v } = record;
  const result: CatalogRow = { row, name: v.name, status: 'ready', reason: 'ready', message: messages.ready };
  const invalid = (reason: Reason) => setRowStatus(result, 'invalid', reason);
  if (!record.widthMatches) return invalid('columnCount');
  if (!v.name || v.name.length > 100) return invalid('invalidName');
  if (currency) {
    if (v.currencyCode && v.currencyCode.toUpperCase() !== currency.code) return invalid('invalidCurrency');
    if (v.unit?.length > 20) return invalid('invalidUnit');
    const price = minorAmount(v.price, currency.minorUnit);
    if (price === undefined) return invalid('invalidPrice');
    const unitCost = v.unitCost ? minorAmount(v.unitCost, currency.minorUnit) : undefined;
    if (v.unitCost && unitCost === undefined) return invalid('invalidUnitCost');
    result.details = { price, unit: v.unit || 'pcs', ...(unitCost !== undefined && { unitCost }) };
  } else {
    if (v.email && !isEmail(v.email)) return invalid('invalidEmail');
    if (v.phone && (v.phone.length > 20 || !/^\+?[\d ().-]+$/.test(v.phone) || !/^\d{3,15}$/.test(v.phone.replace(/\D/g, '')))) return invalid('invalidPhone');
    if (v.address?.length > 200) return invalid('invalidAddress');
    if (v.npwp?.length > 30) return invalid('invalidNpwp');
    result.details = Object.fromEntries(['email', 'phone', 'address', 'npwp'].filter(key => v[key]).map(key => [key, v[key]]));
  }
  return result;
}
