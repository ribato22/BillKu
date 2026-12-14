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

test("upgrading existing bank matches preserves the source, payments and customer receipt links", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const directory = join(__dirname, "../prisma/migrations");
    const correction = "20261205000000_bank_match_version";
    const run = name => db.exec(readFileSync(join(directory, name, "migration.sql"), "utf8"));
    const older = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < correction)
      .map(entry => entry.name).sort();
    for (const migration of older) {
      run(migration);
      if (migration === "20261202100000_bank_reconciliation") {
        db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
        db.exec(readFileSync(join(__dirname, "legacy-billing.sql"), "utf8"));
      }
    }
    db.exec("UPDATE payments SET method='transfer' WHERE id='legacy-payment'");
    const insert = db.prepare(`
      INSERT INTO bank_statement_entries
        (id,business_id,account,account_key,reference,description,date,amount,currency_code,currency_minor_unit,
         invoice_id,invoice_number,payment_id,created_payment)
      VALUES (?, 'legacy-business','Kas','kas',?,'Transfer','2026-02-20',75000,'IDR',0,?,?,?,?)`);
    insert.run("match","R1","legacy-invoice","TEST-001","legacy-payment",0);
    insert.run("reversed","R2","legacy-invoice","TEST-001",null,1);
    insert.run("open","R3",null,null,null,0);
    const ledger = () => db.prepare(`
      SELECT b.id, b.reference, b.amount, b.invoice_id, b.payment_id, b.created_payment,
             p.receipt_public_id, i.total, i.public_id
        FROM bank_statement_entries b LEFT JOIN payments p ON p.id=b.payment_id
        LEFT JOIN invoices i ON i.id=b.invoice_id ORDER BY b.id`).all();
    const before = ledger();
    assert.match(before[0].receipt_public_id, /^[a-f0-9]{32}$/);
    run(correction);
    run("20261214120000_bank_directions");
    assert.equal(db.prepare("SELECT count(*) AS n FROM bank_statement_entries WHERE direction='incoming' AND record_id IS NULL").get().n, 3);
    assert.deepEqual(ledger(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM bank_statement_entries WHERE match_version=0").get().n, 3);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
