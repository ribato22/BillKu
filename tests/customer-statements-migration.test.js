const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

test("upgrading to customer statements leaves existing customers private and their receipt URLs valid", () => {
  const db = new DatabaseSync(":memory:");
  const directory = join(__dirname, "../prisma/migrations");
  const migration = "20261202090000_customer_statements";
  const run = name => db.exec(readFileSync(join(directory, name, "migration.sql"), "utf8"));
  try {
    readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name < migration)
      .map(entry => entry.name).sort().forEach(run);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, "legacy-billing.sql"), "utf8"));
    const readLedger = () => db.prepare(`
      SELECT c.id AS customer, i.public_id AS invoice, i.total, p.amount, p.receipt_public_id AS receipt
      FROM customers c JOIN invoices i ON i.customer_id=c.id JOIN payments p ON p.invoice_id=i.id
    `).all();
    const before = readLedger();
    assert.equal(before.length, 1);
    assert.match(before[0].receipt, /^[a-f0-9]{32}$/);
    run(migration);
    assert.deepEqual(readLedger(), before);
    assert.equal(db.prepare("SELECT count(*) AS shared FROM customer_statement_links").get().shared, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
