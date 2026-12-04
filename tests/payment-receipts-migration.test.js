const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const path = require("node:path");

test("receipt links and the cancellation archive preserve past payments, reversals and invoice balances on upgrade", () => {
  const db = new DatabaseSync(":memory:");
  const dir = path.join(__dirname, "../prisma/migrations");
  const receipts = "20261202080000_payment_receipts";
  const run = name => db.exec(readFileSync(path.join(dir, name, "migration.sql"), "utf8"));
  try {
    readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name < receipts)
      .map(entry => entry.name).sort().forEach(run);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(path.join(__dirname, "legacy-billing.sql"), "utf8"));
    db.exec(`
      INSERT INTO payment_gateway_configs (id,business_id,provider,server_key,updated_at)
        VALUES ('config','legacy-business','MIDTRANS','fixture',CURRENT_TIMESTAMP);
      INSERT INTO payment_links (id,invoice_id,config_id,external_id,payment_url,amount,status,expires_at,paid_at,updated_at)
        SELECT 'gateway',invoice_id,'config','order1','',20000,'PAID',date,date,date FROM payments;
      INSERT INTO payments (id, invoice_id, date, amount, currency_code, method, note, gateway_link_id)
        SELECT 'online',invoice_id,date,20000,currency_code,'transfer','provider confirmation','gateway' FROM payments;
    `);
    const oldFields = "id,invoice_id,date,amount,currency_code,method,note,gateway_link_id,created_at";
    const paymentRows = () => db.prepare("SELECT " + oldFields + " FROM payments ORDER BY id").all();
    const balance = () => db.prepare("SELECT total - (SELECT sum(amount) FROM payments WHERE invoice_id = invoices.id) AS remaining FROM invoices").get().remaining;
    const before = paymentRows();
    assert.equal(balance(), 105000);
    run(receipts);
    assert.deepEqual(paymentRows(), before);
    assert.equal(balance(), 105000);
    const rows = db.prepare("SELECT receipt_public_id, receipt_remaining_after FROM payments").all();
    assert.equal(new Set(rows.map(row => row.receipt_public_id)).size, 2);
    for (const row of rows) {
      assert.match(row.receipt_public_id, /^[a-f0-9]{32}$/);
      assert.equal(row.receipt_remaining_after, null);
    }
    const archive = "20261204010000_cancelled_payments";
    const afterReceipts = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name > receipts && entry.name < archive)
      .map(entry => entry.name).sort();
    afterReceipts.forEach(run);
    db.exec("INSERT INTO reversed_payment_requests (invoice_id, idempotency_key) VALUES ('legacy-invoice','historical-request')");
    const activeRows = db.prepare("SELECT * FROM payments ORDER BY id").all();
    run(archive);
    assert.deepEqual(db.prepare("SELECT * FROM payments ORDER BY id").all(), activeRows);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM cancelled_payments").get().count, 0);
    assert.equal(db.prepare("SELECT idempotency_key FROM reversed_payment_requests").get().idempotency_key, "historical-request");
    assert.equal(balance(), 105000);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    db.close();
  }
});
