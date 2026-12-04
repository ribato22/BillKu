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
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
