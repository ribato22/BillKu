const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('upgrade from v1.17 through v1.23 keeps installments, costs, customer links and active returns intact', () => {
  const dir = join(__dirname, '../prisma/migrations');
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  try {
    readdirSync(dir).filter(name => /^\d+_/.test(name) && name < '20261214060000').sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    db.exec(`INSERT INTO purchase_orders(id,business_id,vendor_name,order_number,status,order_date,updated_at,received_amount,paid_amount)
        VALUES ('po','legacy-business','Supplier','PO-1','received',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,500000,300000);
      INSERT INTO supplier_payments(id,purchase_order_id,request_id,kind,amount,date,actor_id,actor_name)
        VALUES ('paid','po','before','installment',300000,CURRENT_TIMESTAMP,'legacy-user','Owner');
      INSERT INTO invoice_cost_snapshots(invoice_id) VALUES ('legacy-invoice');
      INSERT INTO invoice_item_costs(invoice_id,item_id,unit_cost,currency_code,line_cost)
        VALUES ('legacy-invoice','legacy-item',60000,'IDR','120001');
      UPDATE invoices SET access_revoked_at=CURRENT_TIMESTAMP;
      UPDATE payments SET original_receipt_number='KWT-ORIGINAL';`);
    const snapshot = () => [
      db.prepare('SELECT received_amount,paid_amount,request_id,amount,date,kind FROM purchase_orders o JOIN supplier_payments p ON p.purchase_order_id=o.id').get(),
      db.prepare('SELECT i.total, i.public_id, i.access_revoked_at, p.amount, p.receipt_public_id, p.original_receipt_number FROM invoices i JOIN payments p ON p.invoice_id=i.id').get(),
      db.prepare('SELECT * FROM invoice_item_costs').get(),
    ];
    const before = snapshot();
    migrate('20261214060000_supplier_payment_corrections');
    migrate('20261214070000_sales_returns');
    for (const table of ['sales_returns', 'sales_return_items']) {
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM supplier_payments WHERE corrects_payment_id IS NULL AND revision IS NULL').get().n, 1);
    db.exec(`INSERT INTO sales_returns(id,request_id,payload_hash,business_id,invoice_id,return_number,public_id,
        currency_code,total,credit_amount,refund_amount,remaining_after,refund_method,actor_id,reason)
        VALUES ('ret','req','hash','legacy-business','legacy-invoice','RT-01','old-proof','IDR',
                80000,0,80000,0,'cash','legacy-user','Damaged');
      INSERT INTO sales_return_items(id,sales_return_id,invoice_item_id,description,qty,amount,cost_amount,restock)
        VALUES ('line','ret','legacy-item','Old item',1,80000,'60001',0);`);
    const oldReturn = () => db.prepare(`SELECT public_id,access_revoked_at,total,refund_amount,remaining_after,qty,cost_amount,restock
      FROM sales_returns r JOIN sales_return_items i ON i.sales_return_id=r.id`).get();
    const v120 = oldReturn();
    migrate('20261214080000_sales_return_revisions');
    migrate('20261214090000_purchase_returns');
    assert.deepEqual(oldReturn(), v120);
    assert.equal(db.prepare('SELECT count(*) n FROM sales_returns WHERE reversed_at IS NULL AND replacement_id IS NULL').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_returns').get().n, 0);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});
