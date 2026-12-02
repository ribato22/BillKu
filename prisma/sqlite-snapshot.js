const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { chmod, copyFile, link, lstat, mkdtemp, rm } = require('node:fs/promises');
const { basename, dirname, join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync, backup } = require('node:sqlite');

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function requireEmptyDestination(target) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      await lstat(target + suffix);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    throw new Error('Destination or SQLite sidecar already exists. Choose a fresh database path.');
  }
}

function verifyDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const checks = db.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw new Error('SQLite integrity check failed.');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite foreign key check failed.');
    const { n } = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('users','businesses','customers','invoices','payments')").get();
    if (n !== 5) throw new Error('Missing BillKu billing tables in database.');
  } finally {
    db.close();
  }
}

async function snapshot(action, source, target, expected) {
  await requireEmptyDestination(target);
  // Stage beside the destination so the final hard link publishes a complete file without replacing anything.
  const temporary = await mkdtemp(join(dirname(target), '.billku-snapshot-'));
  const staged = join(temporary, 'staged.db');
  try {
    if (action === 'create') {
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        await backup(db, staged);
      } finally {
        db.close();
      }
      // A WAL-mode source may be active. Publish one independent rollback-journal-mode file.
      const standalone = new DatabaseSync(staged);
      try {
        standalone.exec('PRAGMA journal_mode=DELETE');
      } finally {
        standalone.close();
      }
    } else {
      await copyFile(source, staged);
    }
    await chmod(staged, 0o600);
    const sha = await digest(staged);
    if (action === 'restore' && sha !== expected.toLowerCase()) throw new Error('Snapshot checksum mismatch.');
    verifyDatabase(staged);
    await requireEmptyDestination(target);
    await link(staged, target);
    return sha;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function billingState(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT
      (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS migrations,
      (SELECT count(*) FROM invoices) AS invoices,
      (SELECT count(*) FROM customers) AS customers,
      (SELECT count(*) FROM payments) AS payments,
      (SELECT count(*) FROM credit_notes) AS credits,
      (SELECT count(*) FROM reminder_logs) AS reminders`).get();
  } finally {
    db.close();
  }
}

async function drill(source) {
  const directory = await mkdtemp(join(tmpdir(), 'billku-restore-drill-'));
  try {
    await chmod(directory, 0o700);
    const archive = join(directory, 'snapshot.db');
    const restored = join(directory, 'restored.db');
    const expected = await snapshot('create', source, archive);
    await snapshot('restore', archive, restored, expected);
    const original = billingState(archive);
    const recovered = billingState(restored);
    if (!original.migrations || Object.keys(original).some(key => original[key] !== recovered[key])) {
      throw new Error('Restored BillKu billing or migration state could not be verified.');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  console.log('Restore drill passed: SHA-256, integrity, foreign keys, migrations and billing tables verified.');
}

async function main(args) {
  const [action, source, target, expected] = args;
  if (action === 'drill' && args.length === 2 && source) return drill(resolve(source));
  if (source && target && ((action === 'create' && args.length === 3) ||
      (action === 'restore' && args.length === 4 && /^[0-9a-f]{64}$/i.test(expected)))) {
    const sha = await snapshot(action, resolve(source), resolve(target), expected);
    console.log(sha + '  ' + basename(target));
    return;
  }
  throw new Error('Usage: node prisma/sqlite-snapshot.js create SOURCE.db SNAPSHOT.db | restore SNAPSHOT.db NEW.db SHA256 | drill SOURCE.db');
}

main(process.argv.slice(2)).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
