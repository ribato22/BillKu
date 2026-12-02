const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const path = require("node:path");

test("upgrading a stage 1 database preserves historical receipts and unsupported paid flags", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const directory = path.join(__dirname, "../prisma/migrations");
    const migrations = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const stage2 = "20261202020000_invoice_number_periods";
    const run = name => db.exec(readFileSync(path.join(directory, name, "migration.sql"), "utf8"));
    migrations.filter(name => name < stage2).forEach(run);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(path.join(__dirname, "legacy-billing.sql"), "utf8"));
    db.exec(`
      INSERT INTO invoices (id,business_id,customer_id,invoice_number,public_id,issue_date,due_date,
        status,currency_code,currency_minor_unit,subtotal,total,updated_at)
        SELECT 'review',business_id,customer_id,'OLD-PAID','review-public',issue_date,due_date,
          'paid',currency_code,currency_minor_unit,subtotal,total,updated_at FROM invoices WHERE id='legacy-invoice';
      INSERT INTO credit_notes (id,business_id,customer_id,invoice_id,credit_note_number,status,
        issue_date,total,applied_amount,updated_at)
        VALUES ('credit','legacy-business','legacy-customer','legacy-invoice','CN-OLD','applied',CURRENT_TIMESTAMP,125000,125000,CURRENT_TIMESTAMP);
      INSERT INTO payment_gateway_configs (id,business_id,provider,server_key,updated_at)
        VALUES ('config','legacy-business','MIDTRANS','fixture',CURRENT_TIMESTAMP);
      INSERT INTO payment_links (id,invoice_id,config_id,external_id,payment_url,amount,status,expires_at,paid_at,updated_at)
        SELECT 'link',invoice_id,'config','order1','',amount,'PAID',date,date,date FROM payments;
      UPDATE payments SET note='Paid via MIDTRANS - bank_transfer (order1)' WHERE id='legacy-payment';
    `);
    migrations.filter(name => name >= stage2).forEach(run);
    assert.deepEqual(db.prepare("SELECT id, status FROM invoices ORDER BY id").all().map(r => [r.id, r.status]),
      [["legacy-invoice", "paid"], ["review", "paid"]]);
    const payment = db.prepare("SELECT * FROM payments").get();
    assert.equal(payment.amount, 75000);
    assert.equal(payment.gateway_link_id, "link");
    assert.equal(db.prepare("SELECT count(*) AS n FROM payments").get().n, 1);
    const credit = db.prepare("SELECT * FROM credit_notes").get();
    assert.equal(credit.currency_code, "IDR");
    assert.equal(credit.applied_at, null);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
