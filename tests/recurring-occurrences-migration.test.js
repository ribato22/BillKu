const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('existing monthly schedules and customer receipts survive the recurring-period upgrade', () => {
  const migrations = join(__dirname, '../prisma/migrations');
  const target = '20261207020000_recurring_invoice_occurrences';
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'));
  try {
    for (const name of readdirSync(migrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < target).map(entry => entry.name).sort()) {
      migrate(name);
    }
    db.exec("INSERT INTO currencies VALUES ('IDR', 'Rupiah', 'Rp', 0, 'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO recurring_invoices (id, business_id, customer_id, frequency, next_due_date, updated_at)
      VALUES ('monthly', 'legacy-business', 'legacy-customer', 'monthly', '2027-01-31', CURRENT_TIMESTAMP)`);
    const receipt = db.prepare('SELECT i.public_id, i.total, p.amount, p.receipt_public_id FROM invoices i JOIN payments p ON p.invoice_id = i.id');
    const before = receipt.get();
    assert.ok(before.receipt_public_id);
    migrate(target);
    assert.deepEqual(receipt.get(), before);
    assert.deepEqual({ ...db.prepare('SELECT next_due_date, anchor_day FROM recurring_invoices').get() },
      { next_due_date: '2027-01-31', anchor_day: null });
    assert.equal(db.prepare('SELECT count(*) FROM recurring_invoice_occurrences').get()['count(*)'], 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
