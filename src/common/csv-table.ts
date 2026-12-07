import { BadRequestException } from '@nestjs/common';

type Delimiter = ',' | ';';

// Count only separators in the first header record, even when a quoted label contains punctuation.
function headerDelimiter(input: string): Delimiter {
  let commas = 0;
  let semicolons = 0;
  let quoted = false;
  for (const char of input.trimStart()) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '\n' || char === '\r') break;
    if (char === ',') commas++;
    if (char === ';') semicolons++;
  }
  return semicolons > commas ? ';' : ',';
}

export function readCsvTable(csv: string, delimiter?: Delimiter, options: { maxChars?: number; rowNumbers?: number[]; preserveCellText?: boolean } = {}): string[][] {
  if (typeof csv !== 'string' || csv.length > (options.maxChars ?? 60000) || /[\u0000\uFFFD]/.test(csv)) {
    throw new BadRequestException('Gunakan CSV UTF-8 hingga 60.000 karakter.');
  }
  const input = csv.replace(/^\uFEFF/, '');
  const separator = delimiter ?? headerDelimiter(input);
  const records: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  let rowNumber = 1;

  function finishField() {
    row.push(options.preserveCellText ? value : value.trim());
    value = '';
    closed = false;
  }
  function finishRow() {
    finishField();
    if (row.length > 1 || row[0].trim()) {
      records.push(row);
      options.rowNumbers?.push(rowNumber);
    }
    rowNumber++;
    row = [];
    if (records.length > 201) throw new BadRequestException('Maksimal 200 baris data per impor.');
  }
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char !== '"') value += char;
      else if (input[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (char === separator) finishField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i++;
      finishRow();
    } else if (char === '"' && !closed && !value.trim()) {
      value = '';
      quoted = true;
    } else if (closed && (char === ' ' || char === '\t')) continue;
    else if (closed || char === '"') throw new BadRequestException('Susunan tanda kutip dalam CSV tidak sah.');
    else value += char;
  }
  if (quoted) throw new BadRequestException('Tanda kutip dalam CSV belum ditutup.');
  finishRow();
  return records;
}
