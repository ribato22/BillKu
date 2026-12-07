const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

test('business tax defaults preserve existing tax IDs, invoice amounts and customer receipts on upgrade', () => {
  const directory = join(__dirname, '../prisma/migrations');
  const target = '20261207000000_business_vat_defaults';
  const run = (db, name) => db.exec(readFileSync(join(directory, name, 'migration.sql'), 'utf8'));
  const db = new DatabaseSync(':memory:');
  try {
    const older = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < target)
      .map(entry => entry.name).sort();
    older.forEach(name => run(db, name));
    db.exec("INSERT INTO currencies VALUES ('IDR', 'Rupiah', 'Rp', 0, 'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`UPDATE businesses SET tax_id='0012345678901234' WHERE id='legacy-business';
             UPDATE invoices SET tax_enabled=1, tax_rate_bps=825, tax_amount=16500, total=216500 WHERE id='legacy-invoice'`);
    const invoice = db.prepare(`SELECT i.public_id, i.status, i.tax_enabled, i.tax_rate_bps, i.tax_amount, i.total,
                                       p.amount, p.receipt_public_id FROM invoices i JOIN payments p ON p.invoice_id=i.id`);
    const before = invoice.get();
    assert.ok(before.receipt_public_id);
    run(db, target);
    assert.deepEqual({ ...db.prepare('SELECT tax_id, default_tax_enabled, default_tax_rate_bps FROM businesses').get() },
      { tax_id: '0012345678901234', default_tax_enabled: 0, default_tax_rate_bps: 1100 });
    db.exec('UPDATE businesses SET default_tax_enabled=1, default_tax_rate_bps=1125');
    assert.deepEqual(invoice.get(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
