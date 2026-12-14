import type { Response } from 'express';
import { InvoicesController } from '../invoices/invoices.controller';
import { PrismaService } from '../prisma/prisma.service';
import { TaxService } from './tax.service';

describe('e-Faktur exports use issued invoice amounts', () => {
  const item = (total: bigint, unitPrice = 50n, qty = '1.15') => ({
    description: 'Kain', total, unitPrice, qty,
  });
  const invoice = (invoiceNumber: string, items: ReturnType<typeof item>[], discountAmount: bigint, taxAmount: bigint) => ({
    invoiceNumber, currencyMinorUnit: 0, issueDate: new Date('2026-12-01T12:00:00Z'), customer: { name: 'Toko', npwp: null, address: null },
    items, subtotal: items.reduce((sum, line) => sum + line.total, 0n), discountAmount, taxAmount,
  });
  const records = [
    invoice('LAMA', [item(57n)], 0n, 6n),
    invoice('BARU', [item(58n)], 0n, 6n),
    invoice('DISKON', [item(58n), item(58n)], 1n, 9n),
    invoice('NOL', [item(0n, 0n), item(58n)], 58n, 0n),
  ];
  const db = {
    business: { findUniqueOrThrow: jest.fn().mockResolvedValue({ defaultCurrencyCode: 'IDR' }) },
    currency: { findMany: jest.fn().mockResolvedValue([{ code: 'IDR', minorUnit: 0 }]) },
    invoice: { findMany: jest.fn().mockResolvedValue(records) },
  } as unknown as PrismaService;

  it('emits stored taxable bases and VAT in the invoice export', async () => {
    const res = { set: jest.fn(), send: jest.fn() };
    const controller = new InvoicesController(null!, null!, null!, db, null!);
    await controller.exportEfaktur({ businessId: 'shop', email: 'test@example.test', userId: 'owner' }, undefined, undefined, res as unknown as Response);
    const rows = res.send.mock.calls[0][0].split('\n').slice(1).map((row: string) => row.split(',').slice(10, 12));
    expect(rows).toEqual([['57', '6'], ['58', '6'], ['115', '9'], ['0', '0']]);
  });

  it('reconciles detail lines and summary to booked discounts and VAT for each invoice', async () => {
    const result = await new TaxService(db).generateEFakturCSV('shop');
    const rows = result.csv.split('\n').map(line => line.split(','));
    expect(rows.filter(row => row[0] === 'FK').map(row => row.slice(10, 12)))
      .toEqual([['57', '6'], ['58', '6'], ['115', '9'], ['0', '0']]);
    // Unit price, quantity, gross line, discount, taxable base, VAT.
    expect(rows.filter(row => row[0] === 'OF').map(row => row.slice(3, 9))).toEqual([
      ['50', '1.15', '57', '0', '57', '6'],
      ['50', '1.15', '58', '0', '58', '6'],
      ['50', '1.15', '58', '1', '57', '4'],
      ['50', '1.15', '58', '0', '58', '5'],
      ['0', '1.15', '0', '0', '0', '0'],
      ['50', '1.15', '58', '58', '0', '0'],
    ]);
    expect(result).toMatchObject({ invoiceCount: 4, totalDPP: 230, totalPPN: 21 });
  });
});
