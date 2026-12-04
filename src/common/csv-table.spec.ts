import { readCsvTable } from './csv-table';

describe('shared CSV reader', () => {
  it('detects the delimiter outside a quoted header and preserves commas, escaped quotes and newlines', () => {
    const csv = '\uFEFF\r\n"Nama, usaha";Alamat\r\n"Toko ""A""" ;"Jl. Mawar, 2\nBlok B"\r\n\r\n';
    expect(readCsvTable(csv)).toEqual([['Nama, usaha', 'Alamat'], ['Toko "A"', 'Jl. Mawar, 2\nBlok B']]);
    expect(readCsvTable('name,price\n"",')).toEqual([['name','price'], ['', '']]);
  });

  it('rejects damaged input and more than 200 data rows', () => {
    for (const csv of ['name\n"unfinished', 'name\n"x"y', 'name\nA"b', 'name\n\uFFFD', 'name\n\0']) {
      expect(() => readCsvTable(csv)).toThrow();
    }
    expect(readCsvTable('name\n' + 'a\n'.repeat(200))).toHaveLength(201);
    expect(() => readCsvTable('name\n' + 'a\n'.repeat(201))).toThrow(/200/);
  });
});
