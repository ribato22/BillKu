import { BadRequestException } from '@nestjs/common';

const columns = ['date', 'reference', 'description', 'amount', 'currency'] as const;
type Field = typeof columns[number];
type BankRow = Record<Field, string>;

// Commas and newlines are data inside a quoted field; two consecutive quotes encode one quote.
function records(input: string) {
  let value = '';
  let quoted = false;
  let closed = false;
  let row: string[] = [];
  const result: string[][] = [];
  function finishField() {
    row.push(value.trim());
    value = '';
    closed = false;
  }
  function finishRow() {
    finishField();
    if (row.length > 1 || row[0] !== '') result.push(row);
    row = [];
    if (result.length > 201) throw new BadRequestException('Maksimal 200 mutasi per impor.');
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (input[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === ',') finishField();
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      finishRow();
    } else if (ch === '"' && !value && !closed) quoted = true;
    else if (closed || ch === '"') throw new BadRequestException('Susunan tanda kutip dalam CSV tidak sah.');
    else value += ch;
  }
  if (quoted) throw new BadRequestException('Tanda kutip dalam CSV belum ditutup.');
  finishRow();
  return result;
}

export function parseBankCsv(csv: string): BankRow[] {
  if (typeof csv !== 'string' || csv.length > 60000 || /[\u0000\uFFFD]/.test(csv)) {
    throw new BadRequestException('Gunakan CSV UTF-8 hingga 60.000 karakter.');
  }
  const [head, ...rows] = records(csv.replace(/^\uFEFF/, ''));
  if (!head || head.length !== columns.length || !columns.every(col => head.includes(col))) {
    throw new BadRequestException('Kolom CSV wajib date,reference,description,amount,currency.');
  }
  if (!rows.length) throw new BadRequestException('CSV tidak memiliki mutasi.');
  return rows.map((values, i) => {
    const fail = (message: string) => { throw new BadRequestException('Baris ' + (i + 2) + ': ' + message); };
    if (values.length !== head.length) fail('jumlah kolom tidak sesuai.');
    const row = Object.fromEntries(head.map((name, col) => [name, values[col]])) as BankRow;
    if (!row.reference || row.reference.length > 128 || /[\r\n]/.test(row.reference)) fail('referensi mutasi wajib diisi (maksimal 128 karakter).');
    if (row.description.length > 500) fail('keterangan terlalu panjang (maksimal 500 karakter).');
    const date = new Date(row.date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== row.date) {
      fail('gunakan tanggal kalender YYYY-MM-DD.');
    }
    row.currency = row.currency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(row.currency)) fail('kode mata uang tidak sah.');
    if (!/^\d{1,16}(?:\.\d{1,9})?$/.test(row.amount)) fail('nominal masuk harus positif, gunakan titik desimal tanpa pemisah ribuan.');
    return row;
  });
}

export function minorAmount(value: string, precision: number, record: number) {
  const [whole, fraction = ''] = value.split('.');
  if (precision < 0 || precision > 9 || fraction.length > precision) {
    throw new BadRequestException('Baris ' + record + ': presisi nominal tidak sesuai mata uang.');
  }
  const amount = BigInt(whole + fraction.padEnd(precision, '0'));
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Baris ' + record + ': nominal di luar batas pembayaran.');
  }
  return amount;
}
