const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

test('upgrade keeps pre-existing quotation terms, partial invoice and receipt', () => {
  const migrations = join(__dirname, '../prisma/migrations');
  const target = '20261207010000_quotation_line_totals';
  const db = new DatabaseSync(':memory:');
  const migrate = (name) => db.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'));
  try {
    readdirSync(migrations, { withFileTypes: true }).filter(e => e.isDirectory() && e.name < target)
      .map(e => e.name).sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR', 'Rupiah', 'Rp', 0, 'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO quotations(id, business_id, customer_id, quotation_number, issue_date, valid_until, status, updated_at)
      VALUES ('quote', 'legacy-business', 'legacy-customer', 'Q-1', CURRENT_DATE, CURRENT_DATE, 'accepted', CURRENT_TIMESTAMP);
      INSERT INTO quotation_items(id, quotation_id, description, qty, unit_price) VALUES ('line', 'quote', 'Cloth', 1.15, 50)`);
    const balances = db.prepare('SELECT i.public_id, i.total, p.amount, p.receipt_public_id FROM invoices i JOIN payments p ON p.invoice_id=i.id');
    const before = balances.get();
    assert.ok(before.receipt_public_id);
    migrate(target);
    assert.deepEqual({ ...db.prepare('SELECT qty, unit_price, total FROM quotation_items').get() },
      { qty: 1.15, unit_price: 50, total: null });
    assert.deepEqual(balances.get(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
