const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const root = resolve(__dirname, '..');
const command = (...args) => spawnSync(process.execPath, [join(root, 'prisma/sqlite-snapshot.js'), ...args], { encoding: 'utf8' });
const url = path => 'file:' + path.replaceAll('\\', '/');
function migrate(path) {
  execFileSync(process.execPath, [join(root, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: root, env: { ...process.env, DATABASE_URL: url(path) }, stdio: 'pipe',
  });
}

test('recover a WAL-mode BillKu installation into an empty directory and read the restored invoice through Nest', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'billku-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, 'live.db'), archive = join(dir, 'backup.db');
  const fresh = join(dir, 'new');
  mkdirSync(fresh);
  const target = join(fresh, 'billing.db');
  migrate(live);
  const writer = new DatabaseSync(live);
  const history = 'SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name';
  let migrations;
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'prefix')");
    writer.exec(readFileSync(join(__dirname, 'legacy-billing.sql'), 'utf8'));
    writer.exec(`
      INSERT INTO credit_notes (id,business_id,customer_id,invoice_id,credit_note_number,status,issue_date,total,applied_amount,updated_at)
      VALUES ('credit','legacy-business','legacy-customer','legacy-invoice','CN-1','applied',CURRENT_TIMESTAMP,25000,25000,CURRENT_TIMESTAMP);
      BEGIN IMMEDIATE;
      UPDATE payments SET amount = 99000 WHERE id = 'legacy-payment';
    `);
    migrations = writer.prepare(history).all();
    assert.ok(existsSync(live + '-wal'));
    const created = command('create', live, archive);
    assert.equal(created.status, 0, created.stderr);
    const sha = created.stdout.trim().split(/\s+/)[0];
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), sha);
    const restored = command('restore', archive, target, sha);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(createHash('sha256').update(readFileSync(target)).digest('hex'), sha);
    assert.equal(command('create', live, archive).status, 1);
    assert.equal(command('restore', archive, live, sha).status, 1);
    assert.equal(writer.prepare('SELECT amount FROM payments').get().amount, 99000);
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }
  // Re-run the release's normal Prisma migration command on the restored copy.
  migrate(target);
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    assert.deepEqual(db.prepare(history).all(), migrations);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT amount FROM payments').get().amount, 75000);
  } finally {
    db.close();
  }
  process.env.DATABASE_URL = url(target);
  process.env.JWT_SECRET = randomUUID();
  process.env.NODE_ENV = 'test';
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/src/app.module');
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  try {
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const res = await fetch(base + '/api/v1/invoices/public/legacy-public');
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.invoiceNumber, 'TEST-001');
    assert.equal(data.totalPaid, 75000);
    assert.equal(data.totalCredited, 25000);
    assert.equal(data.remaining, 100000);
  } finally {
    await app.close();
  }
});

test('reject mismatched hashes, invalid databases, existing output and orphaned SQLite sidecars', t => {
  const dir = mkdtempSync(join(tmpdir(), 'billku-recovery-invalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.db'), target = join(dir, 'restored.db');
  writeFileSync(source, 'corrupt');
  const sha = createHash('sha256').update('corrupt').digest('hex');
  for (const [hash, expected] of [['0'.repeat(64), /checksum/i], [sha, /database/i]]) {
    const result = command('restore', source, target, hash);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(target), false);
  }
  const absent = join(dir, 'missing.db');
  assert.equal(command('create', absent, target).status, 1);
  assert.equal(existsSync(absent), false);
  const stray = target + '-journal';
  writeFileSync(stray, 'preserve');
  assert.match(command('restore', source, target, sha).stderr, /exists/i);
  assert.equal(readFileSync(stray, 'utf8'), 'preserve');
  assert.equal(existsSync(target), false);
});

test('one-command drill verifies a private restore, reports no customer information and cleans up even on failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'billku-drill-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, 'private-tenant-name.db');
  const scratch = join(dir, 'drills');
  mkdirSync(scratch);
  migrate(live);
  const run = () => spawnSync(process.execPath, [join(root, 'prisma/sqlite-snapshot.js'), 'drill', live], {
    env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }, encoding: 'utf8',
  });
  const liveBefore = readFileSync(live);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'Restore drill passed: SHA-256, integrity, foreign keys, migrations and billing tables verified.');
  assert.deepEqual(readdirSync(scratch), []);
  assert.deepEqual(readFileSync(live), liveBefore);
  writeFileSync(live, 'damaged');
  const failed = run();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.deepEqual(readdirSync(scratch), []);
});
