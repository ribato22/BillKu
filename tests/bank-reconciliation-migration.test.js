const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

test("adding bank reconciliation preserves manual transfers, their receipts and shared customer balances", () => {
  const db = new DatabaseSync(":memory:");
  const directory = join(__dirname, "../prisma/migrations");
  const migration = "20261202100000_bank_reconciliation";
  const run = name => db.exec(readFileSync(join(directory, name, "migration.sql"), "utf8"));

  try {
    const existing = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < migration)
      .map(entry => entry.name).sort();
    existing.forEach(run);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, "legacy-billing.sql"), "utf8"));
    db.exec("UPDATE payments SET method='transfer' WHERE id='legacy-payment'");
    const share = "1234567890abcdef1234567890abcdef";
    db.prepare("INSERT INTO customer_statement_links (customer_id, public_id) VALUES (?, ?)")
      .run("legacy-customer", share);

    const ledger = () => db.prepare(`
      SELECT s.public_id AS share, i.public_id AS invoice, i.status, i.total - p.amount AS balance,
             p.id AS payment, p.method, p.amount, p.receipt_public_id AS receipt
        FROM customer_statement_links s JOIN invoices i ON i.customer_id = s.customer_id
        JOIN payments p ON p.invoice_id = i.id
    `).all();
    const before = ledger();
    assert.equal(before.length, 1);
    assert.equal(before[0].balance, 125000);
    assert.equal(before[0].share, share);
    assert.match(before[0].receipt, /^[a-f0-9]{32}$/);

    run(migration);
    assert.deepEqual(ledger(), before);
    assert.equal(db.prepare("SELECT COUNT(*) AS entries FROM bank_statement_entries").get().entries, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
