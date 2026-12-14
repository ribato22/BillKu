import { BadRequestException } from '@nestjs/common';
import { readCsvTable } from '../common/csv-table';

const legacyColumns = ['date', 'reference', 'description', 'amount', 'currency'] as const;
const aliases = {
  date: ['date', 'tanggal', 'tanggal transaksi', 'tgl transaksi', 'posting date', 'transaction date'],
  reference: ['reference', 'referensi', 'nomor referensi', 'no referensi', 'no ref', 'id transaksi', 'transaction id'],
  description: ['description', 'deskripsi', 'keterangan', 'uraian', 'berita', 'narration'],
  amount: ['amount', 'jumlah', 'nominal', 'jumlah transaksi'],
  credit: ['credit', 'kredit', 'masuk', 'uang masuk', 'mutasi kredit'],
  debit: ['debit', 'debet', 'keluar', 'uang keluar', 'mutasi debet'],
  direction: ['direction', 'jenis transaksi', 'db/cr', 'd/k', 'debit/kredit', 'debet/kredit', 'tipe transaksi'],
  currency: ['currency', 'mata uang', 'valuta', 'ccy'],
} as const;
type Field = keyof typeof aliases;
export interface BankMapping {
  includeOutgoing?: boolean;
  columns: Partial<Record<Field, string>>;
  mode: 'signed' | 'split';
  dateFormat: 'iso' | 'dmy' | 'mdy';
  numberFormat: 'plain' | 'id' | 'en';
  defaultCurrency: string;
}
type BankRow = { date: string; reference: string; description: string; amount: string; currency: string; direction: 'incoming' | 'outgoing';
  line: number; referenceEditable: boolean; excluded?: 'outgoing' | 'zero' | 'noReference' };

function fail(line: number, message: string): never {
  throw new BadRequestException('Baris ' + line + ': ' + message);
}

function bankTable(csv: string, legacy = false) {
  const [headers, ...rows] = readCsvTable(csv, legacy ? ',' : undefined);
  if (!headers || !rows.length) throw new BadRequestException('CSV tidak memiliki mutasi.');
  if (headers.some(h => !h || h.length > 128 || /[\r\n]/.test(h)) || new Set(headers).size !== headers.length) {
    throw new BadRequestException('Judul kolom harus terisi, berbeda, dan maksimal 128 karakter.');
  }
  return { headers, rows };
}

export function inspectBankCsv(csv: string) {
  const { headers } = bankTable(csv);
  const columns: BankMapping['columns'] = {};
  for (const field of Object.keys(aliases) as Field[]) {
    const matches = headers.filter(h => (aliases[field] as readonly string[]).includes(h.toLowerCase().replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim()));
    if (matches.length === 1) columns[field] = matches[0];
  }
  const mapping: BankMapping = { columns, mode: columns.credit || (columns.debit && !columns.amount) ? 'split' : 'signed', dateFormat: 'iso', numberFormat: 'plain', defaultCurrency: 'IDR' };
  return { headers, mapping };
}

function checkMapping(mapping: BankMapping, headers: string[]) {
  if (!mapping || !['signed','split'].includes(mapping.mode) || !['iso','dmy','mdy'].includes(mapping.dateFormat) ||
      !['plain','id','en'].includes(mapping.numberFormat) || !/^[A-Z]{3}$/.test(mapping.defaultCurrency) ||
      !mapping.columns || typeof mapping.columns !== 'object' || Array.isArray(mapping.columns)) {
    throw new BadRequestException('Format pemetaan CSV tidak sah.');
  }
  const cols = mapping.columns;
  const used: Field[] = ['date','reference','description','currency', ...(mapping.mode === 'split' ? ['credit','debit'] as const : ['amount','direction'] as const)];
  const names = used.map(f => cols[f]).filter(n => n !== undefined && n !== '');
  if ((mapping.includeOutgoing !== undefined && typeof mapping.includeOutgoing !== 'boolean') ||
      !cols.date || (mapping.mode === 'split' ? !cols.credit && !(mapping.includeOutgoing && cols.debit) : !cols.amount) ||
      names.some(n => typeof n !== 'string' || !headers.includes(n)) || new Set(names).size !== names.length) {
    throw new BadRequestException('Pilih kolom tanggal dan nominal yang berbeda dan tersedia dalam CSV.');
  }
}

function calendarDate(value: string, format: BankMapping['dateFormat'], line: number) {
  let iso = value;
  if (format !== 'iso') {
    const m = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(value);
    if (!m) fail(line, 'tanggal tidak sesuai dengan format pilihan.');
    const [day, month] = format === 'dmy' ? [m[1], m[3]] : [m[3], m[1]];
    iso = m[4] + '-' + month.padStart(2,'0') + '-' + day.padStart(2,'0');
  }
  const date = new Date(iso + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== iso) {
    fail(line, 'tanggal kalender tidak sah.');
  }
  return iso;
}

// Parse separators before converting to integer minor units; no floating-point rounding.
function unsignedAmount(input: string, format: BankMapping['numberFormat'], line: number) {
  const valid = format === 'id' ? /^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,9})?$/ :
    format === 'en' ? /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,9})?$/ : /^\d+(?:\.\d{1,9})?$/;
  if (!valid.test(input)) fail(line, 'nominal tidak sesuai format angka pilihan.');
  const value = format === 'id' ? input.replace(/\./g,'').replace(',','.') :
    format === 'en' ? input.replace(/,/g,'') : input;
  if (!/^\d{1,16}(?:\.\d{1,9})?$/.test(value)) fail(line, 'nominal di luar batas pembayaran.');
  return value;
}
const isZero = (value: string) => /^0+(?:\.0+)?$/.test(value);

export function parseBankCsv(csv: string, options?: BankMapping, references: Record<string, string> = {}): BankRow[] {
  const legacy = options === undefined;
  const { headers, rows } = bankTable(csv, legacy);
  if (options === null || !references || typeof references !== 'object' || Array.isArray(references) || Object.entries(references).some(([line,value]) =>
    legacy || !/^[1-9]\d{0,2}$/.test(line) || Number(line) < 2 || Number(line) > rows.length + 1 || typeof value !== 'string' ||
    !value.trim() || value.length > 128 || /[\u0000-\u001f]/.test(value))) {
    throw new BadRequestException('Referensi manual harus menunjuk baris mutasi dan maksimal 128 karakter.');
  }
  if (legacy && (headers.length !== legacyColumns.length || !legacyColumns.every(c => headers.includes(c)))) {
    throw new BadRequestException('Kolom CSV wajib date,reference,description,amount,currency.');
  }
  const mapping: BankMapping = options ?? { columns: Object.fromEntries(legacyColumns.map(c => [c,c])),
    mode:'signed', dateFormat:'iso', numberFormat:'plain', defaultCurrency:'IDR' };
  checkMapping(mapping, headers);
  const result = rows.map((values, index): BankRow => {
    const line = index + 2;
    if (values.length !== headers.length) fail(line, 'jumlah kolom tidak sesuai.');
    const get = (field: Field) => values[headers.indexOf(mapping.columns[field] ?? '')] ?? '';
    const date = calendarDate(get('date'), mapping.dateFormat, line);
    let reference = get('reference');
    if ((legacy && !reference) || reference.length > 128 || /[\r\n]/.test(reference)) fail(line, 'referensi mutasi tidak sah.');
    const description = get('description');
    if (description.length > 500) fail(line, 'keterangan melebihi 500 karakter.');
    const currency = (mapping.columns.currency ? get('currency') : mapping.defaultCurrency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) fail(line, 'kode mata uang tidak sah.');
    let amount: string;
    let outgoing: boolean;
    if (mapping.mode === 'split') {
      const split = (field: 'credit' | 'debit') => {
        const value = get(field);
        return !value || value === '-' ? '0' : unsignedAmount(value, mapping.numberFormat, line);
      };
      const credit = split('credit'), debit = split('debit');
      outgoing = !isZero(debit);
      if (outgoing && !isZero(credit)) fail(line, 'debit dan kredit tidak boleh keduanya terisi dengan nominal.');
      amount = outgoing ? debit : credit;
    } else {
      const raw = get('amount');
      const negative = raw.startsWith('-');
      amount = unsignedAmount(legacy ? raw : raw.replace(/^[+-]/,''), mapping.numberFormat, line);
      outgoing = negative;
      if (mapping.columns.direction) {
        const kind = get('direction').toUpperCase();
        if (['D','DB','DR','DEBIT','DEBET','KELUAR','OUT'].includes(kind)) outgoing = true;
        else if (!['C','K','CR','CREDIT','KREDIT','MASUK','IN'].includes(kind) || negative) {
          fail(line, 'arah debit/kredit tidak jelas atau berlawanan dengan tanda nominal.');
        }
      }
    }
    const skipDebit = outgoing && !mapping.includeOutgoing;
    const referenceEditable = !legacy && !isZero(amount) && !skipDebit && !reference;
    if (Object.prototype.hasOwnProperty.call(references, String(line))) {
      if (!referenceEditable) fail(line, 'referensi manual hanya untuk mutasi yang diimpor tanpa referensi.');
      reference = references[String(line)].trim();
    }
    const excluded = legacy ? undefined : isZero(amount) ? 'zero' : skipDebit ? 'outgoing' : !reference ? 'noReference' : undefined;
    // Banks commonly export ,00 even for IDR. Remove only insignificant decimals in mapped imports.
    if (!legacy && amount.includes('.')) amount = amount.replace(/0+$/,'').replace(/\.$/,'');
    return { line, date, reference, description, amount, currency, direction: outgoing ? 'outgoing' : 'incoming', excluded, referenceEditable };
  });
  const counts = new Map<string, number>();
  for (const row of result) if (!row.excluded) counts.set(row.reference, (counts.get(row.reference) ?? 0) + 1);
  for (const row of result) if (row.referenceEditable && !row.excluded && counts.get(row.reference)! > 1) {
    fail(row.line, 'pilih referensi manual yang berbeda untuk setiap mutasi.');
  }
  return result;
}

export function minorAmount(value: string, precision: number, record: number) {
  const [whole, fraction = ''] = value.split('.');
  if (precision < 0 || precision > 9 || fraction.length > precision) fail(record, 'presisi nominal tidak sesuai mata uang.');
  const amount = BigInt(whole + fraction.padEnd(precision, '0'));
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) fail(record, 'nominal di luar batas pembayaran.');
  return amount;
}
