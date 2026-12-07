const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('upgrading a v1.10.1 business preserves agreed prices, expense currencies, stock and customer receipts', () => {
  const migrations = join(__dirname, '../prisma/migrations');
  const revisions = '20261207030000_quotation_revisions';
  const deliveries = '20261207040000_delivery_note_confirmation';
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'));
  try {
    for (const entry of readdirSync(migrations).filter(name => /^\d+_/.test(name) && name < revisions).sort()) {
      migrate(entry);
    }
    db.exec("INSERT INTO currencies VALUES ('IDR', 'Rupiah', 'Rp', 0, 'before'), ('USD', 'Dollar', '$', 2, 'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO quotations (id, business_id, customer_id, quotation_number, status, issue_date, valid_until, updated_at)
      VALUES ('quote', 'legacy-business', 'legacy-customer', 'OLD', 'accepted', '2026-01-01', '2026-02-01', CURRENT_TIMESTAMP);
      INSERT INTO quotation_items (id, quotation_id, description, qty, unit_price)
      VALUES ('line', 'quote', 'Legacy rounding', 1.15, 50);
      INSERT INTO products (id, business_id, name, track_stock, current_stock, updated_at)
      VALUES ('goods', 'legacy-business', 'Goods', 1, 7, CURRENT_TIMESTAMP);
      INSERT INTO delivery_notes (id, business_id, invoice_id, note_number, delivery_date, recipient)
      VALUES ('note', 'legacy-business', 'legacy-invoice', 'OLD-1', '2026-02-28', 'Customer');
      INSERT INTO delivery_note_items (id, delivery_note_id, description, qty) VALUES ('goods-line', 'note', 'Goods', 2);
      INSERT INTO expenses (id, business_id, category_type, description, amount, currency_code, date, updated_at) VALUES
      ('rupiah', 'legacy-business', 'other', 'Local', 25000, 'IDR', '2026-02-28', CURRENT_TIMESTAMP),
      ('dollar', 'legacy-business', 'other', 'Foreign', 1250, 'USD', '2026-02-28', CURRENT_TIMESTAMP);`);
    const receipt = db.prepare('SELECT i.public_id, i.total, p.amount, p.receipt_public_id FROM invoices i JOIN payments p ON p.invoice_id = i.id');
    const expenses = db.prepare('SELECT amount, currency_code FROM expenses ORDER BY id');
    const originalReceipt = receipt.get();
    const originalExpenses = expenses.all();
    assert.ok(originalReceipt.receipt_public_id);

    migrate(revisions);
    migrate(deliveries);
    assert.deepEqual({ ...db.prepare('SELECT status, accepted_at, revision_of_id, content_version FROM quotations').get() },
      { status: 'accepted', accepted_at: null, revision_of_id: null, content_version: 0 });
    assert.deepEqual({ ...db.prepare('SELECT qty, unit_price, total FROM quotation_items').get() },
      { qty: 1.15, unit_price: 50, total: null });
    assert.equal(db.prepare('SELECT current_stock FROM products').get().current_stock, 7);
    assert.equal(db.prepare('SELECT confirmed_at FROM delivery_notes').get().confirmed_at, null);
    assert.deepEqual({ ...db.prepare('SELECT qty, invoice_item_id, stock_deducted FROM delivery_note_items').get() },
      { qty: 2, invoice_item_id: null, stock_deducted: 0 });
    assert.deepEqual(expenses.all(), originalExpenses);
    assert.deepEqual(receipt.get(), originalReceipt);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
