const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('existing stock, received purchases, approved links and installment receipts survive the upgrade from v1.12.1', () => {
  const dir = join(__dirname, '../prisma/migrations');
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  const purchases = '20261214010000_purchase_receipts';
  try {
    readdirSync(dir).filter(name => /^\d+_/.test(name) && name < purchases).sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before'), ('USD','Dollar','$',2,'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`UPDATE businesses SET default_currency_code='USD';
      INSERT INTO products (id, business_id, name, track_stock, current_stock, unit_cost, unit_cost_currency_code, updated_at)
      VALUES ('p','legacy-business','Item',1,8,275,'USD',CURRENT_TIMESTAMP);
      INSERT INTO purchase_orders (id,business_id,vendor_name,order_number,status,order_date,updated_at) VALUES
        ('arrived','legacy-business','Vendor','PO-1','received',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
        ('pending','legacy-business','Vendor','PO-2','sent',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO purchase_order_items (id,purchase_order_id,product_id,description,qty,unit_price,amount) VALUES
        ('a','arrived','p','Item',4,200,800), ('b','pending','p','Item',2,300,600);
      INSERT INTO quotations (id,business_id,customer_id,quotation_number,status,issue_date,valid_until,updated_at)
      VALUES ('q','legacy-business','legacy-customer','QUO-1','accepted',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO quotation_approval_links (public_id,quotation_id,content_version,snapshot,decision,decision_source,decided_at)
      VALUES ('previous-link','q',0,'{"total":"1000"}','accepted','customer_link',CURRENT_TIMESTAMP);`);
    const before = () => [
      db.prepare('SELECT current_stock, unit_cost, unit_cost_currency_code FROM products').get(),
      db.prepare('SELECT public_id, snapshot, decision, decision_source, decided_at FROM quotation_approval_links').get(),
      db.prepare('SELECT i.public_id, i.total, p.amount, p.receipt_public_id FROM payments p JOIN invoices i ON i.id=p.invoice_id').get(),
    ];
    const original = before();
    assert.ok(original[2].receipt_public_id);
    migrate(purchases);
    migrate('20261214020000_quotation_link_controls');
    assert.deepEqual(before(), original);
    assert.deepEqual(db.prepare('SELECT received_qty FROM purchase_order_items ORDER BY id').all().map(row => row.received_qty), [4, 0]);
    assert.equal(db.prepare("SELECT count(*) n FROM purchase_orders WHERE currency_code='USD' AND currency_minor_unit=2").get().n, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_receipts').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM quotation_approval_links WHERE revoked_at IS NULL AND first_opened_at IS NULL AND last_opened_at IS NULL').get().n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
