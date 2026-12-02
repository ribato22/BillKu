const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function fixture(t, corruptDownload = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'billku-operator-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'operator');
  const volume = path.join(root, 'volume');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(volume);
  const source = path.join(volume, 'billku.db');
  const db = new DatabaseSync(source);
  const migrations = path.resolve(__dirname, '../prisma/migrations');
  for (const name of fs.readdirSync(migrations, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, name, 'migration.sql'), 'utf8'));
  }
  db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
  db.exec(fs.readFileSync(path.join(__dirname, 'legacy-billing.sql'), 'utf8'));
  db.close();
  const options = { dir, project: randomUUID(), environment: randomUUID(), service: randomUUID(), volume: randomUUID() };
  const args = ['--project', options.project, '--environment', options.environment, '--service', options.service];
  let remote;
  function railway(command, env) {
    assert.equal(path.dirname(env.TMPDIR), dir);
    assert.equal(env.TEMP, env.SQLITE_TMPDIR);
    assert.equal(env.TEMP, env.TMPDIR);
    assert.deepEqual(command.slice(1, 7), args);
    if (command[0] === 'ssh' && command[8] === 'node') {
      assert.deepEqual(command.slice(7, 12), ['--', 'node', '/app/prisma/sqlite-snapshot.js', 'create', '/app/data/billku.db']);
      assert.match(command[12], /^\/app\/data\/billku-tmp-[0-9a-f-]{36}\.db$/);
      remote = path.join(volume, path.basename(command[12]));
      return execFileSync(process.execPath, [path.resolve(__dirname, '../prisma/sqlite-snapshot.js'), 'create', source, remote], { encoding: 'utf8' });
    }
    if (command[0] === 'volume') {
      assert.deepEqual(command.slice(7, 12), ['files', '--volume', options.volume, 'download', '/' + path.basename(remote)]);
      assert.equal(path.dirname(path.dirname(command[12])), dir);
      fs.copyFileSync(remote, command[12], fs.constants.COPYFILE_EXCL);
      if (corruptDownload) fs.appendFileSync(command[12], 'corrupted-in-transit');
      return '';
    }
    assert.deepEqual(command.slice(7), ['--', 'rm', '-f', '--', '/app/data/' + path.basename(remote)]);
    fs.unlinkSync(remote);
    return '';
  }
  return { options, railway, volume };
}

test('publishes a restorable operator-owned archive after comparing the remote checksum', t => {
  const { options, railway, volume } = fixture(t);
  const { backup } = require('../scripts/railway-backup');
  fs.writeFileSync(path.join(options.dir, 'older.db'), 'keep this archive');
  const saved = backup(options, railway);
  const sha = createHash('sha256').update(fs.readFileSync(saved)).digest('hex');
  assert.ok(path.basename(saved).endsWith(sha + '.db'));
  const restored = new DatabaseSync(saved, { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT i.total - p.amount AS balance FROM invoices i JOIN payments p ON p.invoice_id = i.id').get().balance, 125000);
  } finally { restored.close(); }
  assert.deepEqual(fs.readdirSync(options.dir).sort(), [path.basename(saved), 'older.db'].sort());
  assert.equal(fs.readFileSync(path.join(options.dir, 'older.db'), 'utf8'), 'keep this archive');
  assert.deepEqual(fs.readdirSync(volume), ['billku.db']);
});

test('failed verification removes the transient remote and local copies and leaves older archives intact', t => {
  const { options, railway, volume } = fixture(t, true);
  const { backup } = require('../scripts/railway-backup');
  fs.writeFileSync(path.join(options.dir, 'older.db'), 'keep this archive');
  assert.throws(() => backup(options, railway), /verification failed/i);
  assert.deepEqual(fs.readdirSync(options.dir), ['older.db']);
  assert.equal(fs.readFileSync(path.join(options.dir, 'older.db'), 'utf8'), 'keep this archive');
  assert.deepEqual(fs.readdirSync(volume), ['billku.db']);
});

test('download from an unavailable volume cleans this run’s snapshot on the originating service', t => {
  const { options, railway, volume } = fixture(t);
  const { backup } = require('../scripts/railway-backup');
  assert.throws(() => backup(options, (args, env) => {
    if (args[0] === 'volume') throw Error('volume unavailable');
    return railway(args, env);
  }), /Volume download failed/);
  assert.deepEqual(fs.readdirSync(options.dir), []);
  assert.deepEqual(fs.readdirSync(volume), ['billku.db']);
});

test('an absent local destination prevents any remote operation', t => {
  const { options } = fixture(t);
  const { backup } = require('../scripts/railway-backup');
  options.dir = path.join(options.dir, 'missing');
  let calls = 0;
  assert.throws(() => backup(options, () => { calls++; }), { code: 'ENOENT' });
  assert.equal(calls, 0);
});

for (const interrupt of [false, true]) {
  test(interrupt ? 'interrupted OpenSSH stream removes its local partial and only its own remote snapshot'
    : 'direct OpenSSH streams binary snapshot through a file descriptor and verifies it without Railway CLI', t => {
    const { options, volume } = fixture(t);
    const config = path.join(options.dir, 'test SSH config');
    fs.writeFileSync(config, 'Host billku-backup\n  HostName ssh.railway.com\n', { mode: 0o600 });
    const { backup } = require('../scripts/railway-backup');
    const source = path.join(volume, 'billku.db');
    fs.writeFileSync(path.join(volume, 'unrelated.db'), 'keep');
    const calls = [];
    let created;
    function ssh(executable, args, settings) {
      assert.match(executable, /(?:^|[\\/])ssh(?:\.exe)?$/i);
      assert.equal(args[args.indexOf('-F') + 1], config);
      assert.ok(args.includes('-T') && args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes'));
      const command = args.slice(args.indexOf('billku-backup') + 1);
      calls.push(command[0]);
      if (command[0] === 'node') {
        assert.deepEqual(command.slice(0, -1), ['node', '/app/prisma/sqlite-snapshot.js', 'create', '/app/data/billku.db']);
        assert.match(command.at(-1), /^\/app\/data\/billku-tmp-[0-9a-f-]{36}\.db$/);
        created = path.join(volume, path.basename(command.at(-1)));
        return execFileSync(process.execPath, [path.resolve(__dirname, '../prisma/sqlite-snapshot.js'), 'create', source, created], settings);
      }
      if (command[0] === 'cat') {
        assert.deepEqual(command, ['cat', '--', '/app/data/' + path.basename(created)]);
        assert.equal(typeof settings.stdio[1], 'number');
        assert.ok(!settings.encoding);
        if (interrupt) {
          fs.writeSync(settings.stdio[1], Buffer.from([0, 0xff, 0xf3]));
          throw Error('connection interrupted');
        }
        // Real child stdout contains arbitrary bytes, including invalid UTF-8.
        return execFileSync(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', created], settings);
      }
      assert.deepEqual(command, ['rm', '-f', '--', '/app/data/' + path.basename(created)]);
      fs.unlinkSync(created);
      return '';
    }
    const collect = () => backup({ dir: options.dir, sshConfig: config }, () => assert.fail('direct mode used Railway CLI'), ssh);
    if (interrupt) {
      assert.throws(collect, /download failed/i);
      assert.deepEqual(fs.readdirSync(options.dir), [path.basename(config)]);
    } else {
      const archive = collect();
      const sha = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
      assert.ok(path.basename(archive).endsWith(sha + '.db'));
      assert.deepEqual(fs.readdirSync(options.dir).sort(), [path.basename(config), path.basename(archive)].sort());
    }
    assert.deepEqual(calls, ['node', 'cat', 'rm']);
    assert.deepEqual(fs.readdirSync(volume).sort(), ['billku.db', 'unrelated.db']);
  });
}
