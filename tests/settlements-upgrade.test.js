const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('upgrade from v1.17 preserves costs, documents and old return settlements without replaying money or stock', () => {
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
    db.exec(`INSERT INTO purchase_order_items(id,purchase_order_id,description,qty,unit_price,amount)
        VALUES ('part','po','Material',5,100000,500000);
      INSERT INTO purchase_receipts(id,purchase_order_id,actor_id,actor_name,billable)
        VALUES ('intake','po','legacy-user','Owner',1);
      INSERT INTO purchase_receipt_items(id,receipt_id,item_id,expected_received_qty,qty,actual_qty)
        VALUES (1,'intake','part',0,5,5);`);
    const claim = db.prepare(`INSERT INTO purchase_returns(id,purchase_order_id,receipt_item_id,request_id,payload_hash,mode,qty,total,
       credit_amount,refund_amount,reason,actor_id,actor_name,settled_at,settlement_request_id,refund_method,settlement_actor_name)
       VALUES (?,'po',1,?,'hash',?,?,?,?,?,'Broken','legacy-user','Owner',?,?,?,'Receiver')`);
    claim.run('money','r1','refund',1,100000,30000,70000,1785000000000,'settle-1','transfer');
    claim.run('goods','r2','replacement',2,200000,0,0,1785000000000,'settle-2',null);
    claim.run('debt','r3','refund',1,100000,100000,0,1785000000000,null,null);
    claim.run('open','r4','refund',1,100000,0,100000,null,null,null);
    const counts = () => ['supplier_payments', 'stock_movements', 'purchase_returns']
      .map(table => db.prepare('SELECT count(*) n FROM ' + table).get().n);
    const v123 = counts();
    migrate('20261214100000_partial_supplier_settlements');
    assert.deepEqual(counts(), v123);
    const settlements = db.prepare(`SELECT id, purchase_return_id, request_id, qty, amount, date, refund_method, actor_name,
      payload_hash FROM purchase_return_settlements ORDER BY request_id`).all();
    assert.deepEqual(settlements.map(row => Object.values(row)), [
      ['money','money','settle-1',0,70000,1785000000000,'transfer','Receiver',null],
      ['goods','goods','settle-2',2,0,1785000000000,null,'Receiver',null],
    ]);
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_returns WHERE source_settlement_id IS NULL').get().n, 4);
    assert.throws(() => db.exec("UPDATE purchase_returns SET source_settlement_id='missing' WHERE id='open'"), /FOREIGN KEY/);
    migrate('20261214110000_supplier_settlement_corrections');
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_return_settlement_corrections').get().n, 0);
    assert.deepEqual(counts(), v123);
    assert.deepEqual(db.prepare('SELECT id,amount,qty FROM purchase_return_settlements ORDER BY request_id').all().map(Object.values),
      [['money',70000,0],['goods',0,2]]);
    migrate('20261214120000_bank_directions');
    migrate('20261214130000_monthly_close');
    migrate('20261214140000_pending_gateway_payments');
    migrate('20261214150000_bank_allocations');
    migrate('20261214160000_customer_balance');
    migrate('20261214170000_receipt_excess');
    migrate('20261214180000_balance_reversals');
    migrate('20261214190000_midtrans_recovery');
    migrate('20261215020000_opening_balances');
    migrate('20261215030000_account_books');
    migrate('20261215040000_internal_transfers');
    assert.equal(db.prepare('SELECT count(*) n FROM internal_transfers').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM opening_balances').get().n, 0);
    db.exec(`INSERT INTO opening_balances(id,business_id,kind,account,account_key,currency_code,currency_minor_unit,amount,date)
        VALUES ('a','legacy-business','bank','A','a','IDR',0,450000,CURRENT_TIMESTAMP),
          ('b','legacy-business','cash','B','b','IDR',0,0,CURRENT_TIMESTAMP);
      INSERT INTO internal_transfers(id,business_id,request_id,payload_hash,source_id,target_id,currency_code,amount,date,actor_id)
        VALUES ('tr','legacy-business','before','hash','a','b','IDR',300000,CURRENT_TIMESTAMP,'legacy-user');`);
    migrate('20261215050000_refund_accounts');
    migrate('20261215060000_transfer_revisions');
    db.exec(`INSERT INTO bank_statement_entries(id,business_id,account,account_key,reference,description,date,amount,currency_code,currency_minor_unit,match_version)
      VALUES ('s1','legacy-business','A','a','1','Satu',CURRENT_TIMESTAMP,250000,'IDR',0,3),
             ('s2','legacy-business','A','a','2','Dua',CURRENT_TIMESTAMP,120000,'IDR',0,0),
             ('s3','legacy-business','B','b','3','Tiga',CURRENT_TIMESTAMP,10000,'IDR',0,0);`);
    const statements = () => db.prepare('SELECT id,account,reference,date,amount,match_version FROM bank_statement_entries ORDER BY id').all();
    const priorStatements = statements();
    migrate('20261215070000_bank_import_batches');
    migrate('20261215080000_invoice_create_requests');
    db.exec(`INSERT INTO quotations(id,business_id,customer_id,quotation_number,status,issue_date,valid_until,updated_at)
      VALUES ('legacy-q','legacy-business','legacy-customer','QUO-1','accepted',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO recurring_invoices(id,business_id,customer_id,frequency,next_due_date,tax_enabled,tax_rate_bps,updated_at)
      VALUES ('legacy-r','legacy-business','legacy-customer','monthly',CURRENT_TIMESTAMP,1,1125,CURRENT_TIMESTAMP)`);
    migrate('20261215090000_document_pricing');
    migrate('20261215100000_document_requests');
    migrate('20261220010000_product_archive');
    migrate('20261220020000_purchase_return_corrections');
    db.exec(`INSERT INTO pos_sessions(id,business_id,cashier_id,cashier_name,total_sales,total_tx)
      VALUES ('session','legacy-business','legacy-user','Owner',110,1);
      INSERT INTO pos_transactions(id,business_id,session_id,receipt_number,subtotal,tax_amount,total)
      VALUES ('sale','legacy-business','session','RCP-1',100,10,110);
      INSERT INTO pos_transaction_items(id,transaction_id,product_name,unit_price,amount)
      VALUES ('part','sale','Item',100,100)`);
    migrate('20261221010000_pos_reporting');
    migrate('20261221020000_pos_barcodes');
    migrate('20261221030000_pos_bank_matches');
    migrate('20261221040000_pos_adjustments');
    migrate('20261221050000_pos_returns');
    assert.deepEqual(Object.values(db.prepare('SELECT voided_at, corrected_at, tax_percent FROM pos_transactions WHERE id=?')
      .get('sale')), [null, null, null]);
    assert.equal(db.prepare('SELECT count(*) n FROM pos_returns').get().n, 0);
    assert.throws(() => db.exec(`INSERT INTO pos_returns
      (id,business_id,transaction_id,currency_code,currency_minor_unit,total,tax_amount,cost_amount,payment_method,items,reason)
      VALUES ('r','legacy-business','absent','IDR',0,10,0,'0','transfer','[]','Test')`), /FOREIGN KEY/);
    db.exec(`INSERT INTO pos_returns
      (id,business_id,transaction_id,currency_code,currency_minor_unit,total,tax_amount,cost_amount,payment_method,items,reason)
      VALUES ('old','legacy-business','sale','IDR',0,10,0,'0','transfer','[]','Test')`);
    migrate('20261221060000_pos_return_revisions');
    migrate('20261221070000_pos_drawer');
    migrate('20261221080000_drawer_changes');
    migrate('20261221090000_shift_handovers');
    migrate('20261221110000_drawer_handovers');
    migrate('20261221111000_pos_refund_allocations');
    const legacyShift = db.prepare('SELECT * FROM pos_sessions WHERE id=?').get('session');
    assert.equal(legacyShift.previous_cash, null);
    assert.equal(legacyShift.review_version, null);
    assert.equal(legacyShift.handover_snapshot, null);
    assert.equal(db.prepare('SELECT count(*) n FROM pos_refund_allocations').get().n, 0);
    assert.throws(() => db.exec("INSERT INTO pos_refund_allocations VALUES ('old','missing','debit')"), /FOREIGN KEY/);
    assert.deepEqual(Object.values(db.prepare('SELECT total,cancelled_at,revised_at,replaces_id FROM pos_returns WHERE id=?')
      .get('old')), [10, null, null, null]);
    assert.equal(db.prepare('SELECT drawer_account_id FROM pos_sessions WHERE id=?').get('session').drawer_account_id, null);
    assert.throws(() => db.exec("UPDATE pos_sessions SET drawer_account_id='missing'"), /FOREIGN KEY/);
    for (const table of ['pos_bank_matches', 'pos_bank_allocations', 'pos_drawer_movements']) {
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM products WHERE barcode IS NOT NULL').get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM pragma_index_list('products') WHERE name='products_business_id_barcode_key' AND [unique]=1").get().n, 1);
    // Old tickets carry no reliable evidence of currency or historical cost.
    assert.deepEqual(Object.values(db.prepare(`SELECT s.total_sales,s.currency_code,s.currency_minor_unit,
        t.receipt_number,t.total,t.currency_code AS code,t.currency_minor_unit AS digits,t.cash_account_id,i.amount,i.cost_amount
      FROM pos_transactions t JOIN pos_sessions s ON s.id=t.session_id
      JOIN pos_transaction_items i ON i.transaction_id=t.id`).get()), [110,null,null,'RCP-1',110,null,null,null,100,null]);
    assert.throws(() => db.exec("UPDATE pos_transactions SET cash_account_id='missing'"), /FOREIGN KEY/);
    assert.deepEqual(counts(), v123);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM purchase_return_corrections').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM purchase_returns').get().n, 4);
    assert.equal(db.prepare('SELECT count(*) n FROM document_create_requests').get().n, 0);
    db.exec(`INSERT INTO document_create_requests (business_id,kind,client_request_id,payload_hash,quotation_id)
      VALUES ('legacy-business','quotation','test','snapshot','legacy-q');
      INSERT INTO document_create_requests (business_id,kind,client_request_id,payload_hash,recurring_id)
      VALUES ('legacy-business','recurring','test','snapshot','legacy-r')`);
    assert.throws(() => db.exec(`INSERT INTO document_create_requests (business_id,kind,client_request_id,payload_hash)
      VALUES ('legacy-business','quotation','test','different')`), /UNIQUE/);
    assert.deepEqual(Object.values(db.prepare('SELECT status, discount_type, discount_value, tax_enabled, tax_rate_bps FROM quotations WHERE id=?').get('legacy-q')),
      ['accepted',null,0,0,0]);
    assert.deepEqual(Object.values(db.prepare('SELECT discount_type, discount_value, tax_enabled, tax_rate_bps FROM recurring_invoices WHERE id=?').get('legacy-r')),
      [null,0,1,1125]);
    assert.equal(db.prepare('SELECT count(*) n FROM invoice_create_requests').get().n, 0);
    assert.deepEqual(statements(), priorStatements);
    assert.deepEqual(db.prepare(`SELECT s.id,i.account_id,i.revision,i.created_at FROM bank_statement_entries s
      JOIN bank_imports i ON i.id=s.import_id WHERE s.id IN ('s1','s2','s3') ORDER BY s.id`).all().map(Object.values),
      [['s1','a',0,null],['s2','a',0,null],['s3',null,0,null]]);
    assert.deepEqual({ ...db.prepare('SELECT amount,revision,cancelled_at FROM internal_transfers WHERE id=?').get('tr') },
      { amount: 300000, revision: 0, cancelled_at: null });
    for (const table of ['payments', 'expenses', 'supplier_payments', 'sales_returns', 'customer_balance_uses']) {
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table + ' WHERE cash_account_id IS NOT NULL').get().n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM purchase_orders WHERE legacy_cash_account_id IS NOT NULL').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM payment_links WHERE last_checked_at IS NOT NULL OR checkout_sandbox IS NOT NULL').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM customer_balance_reversals').get().n, 0);
    for (const table of ['payments', 'cancelled_payments']) {
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table + ' WHERE receipt_excess_amount IS NOT NULL').get().n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM customer_balance_uses').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM pending_gateway_payments').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM bank_allocations').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM businesses WHERE closed_through IS NOT NULL OR closing_revision <> 0').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM monthly_closures').get().n, 0);
    assert.deepEqual(oldReturn(), v120);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});
