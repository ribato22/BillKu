const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('v1.11.0 handovers, expenses, approvals and receipts survive the v1.12.0 upgrade', () => {
  const path = join(__dirname, '../prisma/migrations');
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(path, name, 'migration.sql'), 'utf8'));
  const upgrades = [
    '20261207050000_delivery_corrections',
    '20261207060000_expense_request_keys',
    '20261207070000_quotation_approval_links',
  ];
  try {
    readdirSync(path).filter(name => /^\d+_/.test(name) && name < upgrades[0]).sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before'), ('USD','Dollar','$',2,'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO products (id, business_id, name, track_stock, current_stock, updated_at)
      VALUES ('p','legacy-business','Item',1,3,CURRENT_TIMESTAMP);
      UPDATE invoice_items SET product_id='p' WHERE id='legacy-item';
      INSERT INTO delivery_notes (id,business_id,invoice_id,note_number,delivery_date,recipient,confirmed_at)
      VALUES ('n','legacy-business','legacy-invoice','SJ-OLD','2026-03-01','Customer','2026-03-01');
      INSERT INTO delivery_note_items (id,delivery_note_id,description,qty,invoice_item_id,stock_product_id,stock_deducted)
      VALUES ('l','n','Item',2,'legacy-item','p',2);
      INSERT INTO expenses (id,business_id,category_type,description,amount,currency_code,date,updated_at)
      VALUES ('e','legacy-business','other','Expense',1250,'USD','2026-03-01',CURRENT_TIMESTAMP);
      INSERT INTO quotations (id,business_id,customer_id,quotation_number,status,issue_date,valid_until,updated_at)
      VALUES ('q','legacy-business','legacy-customer','ORIGINAL','accepted','2026-02-01','2026-03-01',CURRENT_TIMESTAMP);
      INSERT INTO quotations (id,business_id,customer_id,quotation_number,status,issue_date,valid_until,updated_at,accepted_at)
      VALUES ('converted-direct','legacy-business','legacy-customer','DIRECT','converted','2026-02-01','2026-03-01',CURRENT_TIMESTAMP,NULL),
      ('converted-approved','legacy-business','legacy-customer','APPROVED','converted','2026-02-01','2026-03-01',CURRENT_TIMESTAMP,'2026-02-05');
      INSERT INTO quotation_items (id,quotation_id,description,qty,unit_price,total)
      VALUES ('qi','q','Line',1,50000,50000);`);
    const queries = [
      'SELECT id, current_stock FROM products',
      'SELECT id, confirmed_at FROM delivery_notes',
      'SELECT id, invoice_item_id, qty, stock_product_id, stock_deducted FROM delivery_note_items',
      'SELECT id, currency_code, amount FROM expenses',
      'SELECT id, status, content_version, accepted_at FROM quotations ORDER BY id',
      'SELECT id, qty, unit_price, total FROM quotation_items',
      'SELECT i.public_id, i.total, p.receipt_public_id, p.amount FROM invoices i JOIN payments p ON p.invoice_id = i.id',
    ];
    const snapshot = () => queries.map(sql => db.prepare(sql).all());
    const original = snapshot();
    assert.ok(original.every(rows => rows.length >= 1));
    assert.ok(original.at(-1)[0].receipt_public_id);
    upgrades.forEach(migrate);
    assert.deepEqual(snapshot(), original);
    const confirmed = db.prepare('SELECT id FROM quotations WHERE converted_with_approval=1').all();
    assert.deepEqual(confirmed.map(row => row.id), ['converted-approved']);
    for (const table of ['delivery_corrections', 'expense_create_requests', 'quotation_approval_links']) {
      assert.equal(db.prepare('SELECT count(*) AS total FROM ' + table).get().total, 0);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
