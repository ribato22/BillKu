const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

test('v2.56.0 to v2.59.0 preserves cash and payment history and prevents duplicate physical counts', () => {
  const dir = join(__dirname, '../prisma/migrations');
  const upgrade = '20261222080000_cash_counts';
  const db = new DatabaseSync(':memory:');
  const migrate = name => db.exec(readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  try {
    readdirSync(dir).filter(name => /^\d+_/.test(name) && name < upgrade).sort().forEach(migrate);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    // The original payment has no account. Only the second payment belongs to this drawer.
    db.exec(`INSERT INTO opening_balances(id,business_id,kind,account,account_key,currency_code,currency_minor_unit,amount,date,version)
        VALUES ('drawer','legacy-business','cash','Kas','kas','IDR',0,100000,'2026-02-01',3);
      INSERT INTO payments(id,invoice_id,date,amount,currency_code,method,cash_account_id,idempotency_key,receipt_remaining_after)
        VALUES ('cash-payment','legacy-invoice','2026-02-21',50000,'IDR','cash','drawer','pay-once',75000);`);
    const history = () => ({
      accounts: db.prepare('SELECT * FROM opening_balances ORDER BY id').all(),
      payments: db.prepare('SELECT * FROM payments ORDER BY id').all(),
    });
    const before = history();
    migrate(upgrade);
    assert.deepEqual(history(), before);
    assert.equal(db.prepare('SELECT count(*) n FROM cash_counts').get().n, 0);

    const add = db.prepare(`INSERT INTO cash_counts(id,account_id,business_id,request_id,payload_hash,prior_id,
        action,currency_code,currency_minor_unit,original_book,original_expected,before,after,delta,physical_delta,reason,actor_name)
      VALUES (?,?,'legacy-business',?,'hash',?,?,'IDR',0,150000,150000,?,?,?,?,'Recount','Owner')`);
    const count = (id, account = 'drawer', action = 'count', delta = -2000) =>
      add.run(id, account, 'req-1', null, action, 150000, 148000, delta, -2000);
    assert.throws(() => count('orphan', 'missing'), /FOREIGN KEY/);
    assert.throws(() => count('bad-action', 'drawer', 'edit'), /CHECK/);
    assert.throws(() => count('bad-delta', 'drawer', 'count', 2000), /CHECK/);
    count('first');
    assert.throws(() => count('replay'), /UNIQUE.*business_id.*request_id/);
    add.run('second', 'drawer', 'req-2', 'first', 'correct', 148000, 149000, 1000, -1000);
    assert.throws(() => add.run('stale', 'drawer', 'req-3', 'first', 'cancel', 148000, 150000, 2000, 0),
      /UNIQUE.*prior_id/);
    add.run('last', 'drawer', 'req-4', 'second', 'cancel', 149000, 150000, 1000, 0);
    assert.deepEqual({ ...db.prepare('SELECT count(*) n, sum(delta) net FROM cash_counts').get() }, { n: 3, net: 0 });
    assert.deepEqual(history(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});
