const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('v1.14 partial deliveries open with unchanged stock, no inferred debt, and the same customer URLs', () => {
  const dir = join(__dirname, '../prisma/migrations');
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  try {
    readdirSync(dir).filter(name => /^\d+_/.test(name) && name < '20261214030000').sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO products(id,business_id,name,track_stock,current_stock,unit_cost,unit_cost_currency_code,updated_at)
        VALUES ('p','legacy-business','Stock',1,8,275,'IDR',CURRENT_TIMESTAMP),
               ('u','legacy-business','Unpriced',1,5,NULL,NULL,CURRENT_TIMESTAMP);
      INSERT INTO purchase_orders(id,business_id,vendor_name,order_number,status,order_date,updated_at)
        VALUES ('po','legacy-business','Supplier','PO-1','sent',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO purchase_order_items(id,purchase_order_id,product_id,description,qty,received_qty,unit_price,amount)
        VALUES ('line','po','p','Stock',4,2,275,1100);
      INSERT INTO purchase_receipts(id,purchase_order_id,actor_id,actor_name) VALUES ('r','po','legacy-user','Owner');
      INSERT INTO purchase_receipt_items(receipt_id,item_id,expected_received_qty,qty,actual_qty,stock_product_id)
        VALUES ('r','line',0,2,2,'p');
      INSERT INTO quotations(id,business_id,customer_id,quotation_number,status,issue_date,valid_until,updated_at)
        VALUES ('q','legacy-business','legacy-customer','Q-1','accepted',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO quotation_approval_links(public_id,quotation_id,content_version,snapshot,decision,decision_source,decided_at)
        VALUES ('q-link','q',0,'{}','accepted','customer_link',CURRENT_TIMESTAMP);`);
    const snapshot = () => db.prepare(`SELECT i.public_id, i.total, p.receipt_public_id, p.amount, q.public_id AS quote_url,
      q.decision, q.snapshot, q.decided_at FROM invoices i JOIN payments p ON p.invoice_id=i.id CROSS JOIN quotation_approval_links q`).get();
    const before = snapshot();
    assert.ok(before.receipt_public_id);
    migrate('20261214030000_supplier_payments');
    migrate('20261214040000_stock_movements');
    migrate('20261214050000_customer_link_access');
    assert.deepEqual(snapshot(), before);
    assert.equal(db.prepare('SELECT shared_customer_id FROM quotation_approval_links').get().shared_customer_id, 'legacy-customer');
    for (const table of ['invoices', 'payments', 'cancelled_payments', 'payment_links', 'customer_statement_links']) {
      assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE access_revoked_at IS NOT NULL OR access_expires_at IS NOT NULL`).get().n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM supplier_payments').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_orders WHERE has_legacy_receipts=1 AND received_amount=0 AND paid_amount=0').get().n, 1);
    assert.equal(db.prepare('SELECT billable FROM purchase_receipts').get().billable, 0);
    assert.equal(db.prepare('SELECT received_qty FROM purchase_order_items').get().received_qty, 2);
    assert.deepEqual(db.prepare(`SELECT p.id, m.kind, m.delta, m.current_stock, m.stock_value, p.current_stock AS on_hand
      FROM stock_movements m JOIN products p ON m.product_id=p.id ORDER BY p.id`).all().map(row => Object.values(row)),
      [['p','opening',8,8,'2200',8], ['u','opening',5,5,null,5]]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});
