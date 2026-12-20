const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

test("upgrading a stocked catalog preserves the selling price and leaves the acquisition cost unknown", () => {
  const db = new DatabaseSync(":memory:");
  const migrations = join(__dirname, "../prisma/migrations");
  const target = "20261204000000_product_unit_cost";
  const apply = name => db.exec(readFileSync(join(migrations, name, "migration.sql"), "utf8"));
  try {
    readdirSync(migrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < target)
      .map(entry => entry.name).sort().forEach(apply);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, "legacy-billing.sql"), "utf8"));
    db.exec(`
      INSERT INTO products (id, business_id, name, price, track_stock, current_stock, updated_at)
      VALUES ('old-product', 'legacy-business', 'Stock on hand', 100000, 1, 3, CURRENT_TIMESTAMP);
      UPDATE invoice_items SET product_id = 'old-product' WHERE id = 'legacy-item';
    `);
    apply(target);
    const product = db.prepare("SELECT price, current_stock, unit_cost, unit_cost_currency_code FROM products").get();
    assert.deepEqual({ ...product }, { price: 100000, current_stock: 3, unit_cost: null, unit_cost_currency_code: null });
    assert.equal(db.prepare("SELECT product_id FROM invoice_items").get().product_id, "old-product");
    db.exec("UPDATE products SET unit_cost = 75000, unit_cost_currency_code = 'IDR'");
    const snapshot = "20261204030000_invoice_item_costs";
    readdirSync(migrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name > target && entry.name <= snapshot)
      .map(entry => entry.name).sort().forEach(apply);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM invoice_cost_snapshots").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM invoice_item_costs").get().n, 0);
    assert.equal(db.prepare("SELECT total FROM invoices WHERE id='legacy-invoice'").get().total, 200000);
    assert.equal(db.prepare("SELECT amount FROM payments WHERE id='legacy-payment'").get().amount, 75000);
    readdirSync(migrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name > snapshot)
      .map(entry => entry.name).sort().forEach(apply);
    assert.deepEqual({ ...db.prepare("SELECT id, archived_at, current_stock, unit_cost FROM products").get() },
      { id: "old-product", archived_at: null, current_stock: 3, unit_cost: 75000 });
    assert.equal(db.prepare("SELECT product_id FROM invoice_items WHERE id='legacy-item'").get().product_id, "old-product");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
