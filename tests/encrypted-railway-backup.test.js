const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encryptedBackup } = require('../scripts/encrypted-railway-backup');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billku-cms-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scratch = path.join(dir, 'scratch');
  const output = path.join(dir, 'output');
  fs.mkdirSync(scratch, { mode: 0o700 });
  fs.mkdirSync(output, { mode: 0o700 });
  const recipient = path.join(dir, 'public.pem');
  const password = randomBytes(24).toString('base64');
  const openssl = (args, input) => execFileSync(process.env.BILLKU_OPENSSL || 'openssl', args, {
    cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], input,
  });
  openssl(['req', '-newkey', 'rsa:3072', '-x509', '-subj', '/CN=BillKu Synthetic Test', '-days', '1',
    '-keyout', 'test.key', '-out', recipient, '-passout', 'stdin'], password + '\n');
  openssl(['pkcs12', '-export', '-inkey', 'test.key', '-in', recipient, '-out', 'test.pfx',
    '-passin', 'stdin', '-passout', 'stdin'], password + '\n' + password + '\n');
  return { dir, options: { scratch, output, recipient }, openssl, password };
}

test('a verified snapshot is published only as authenticated ciphertext recoverable using the owner PFX', async t => {
  const { dir, options, openssl, password } = fixture(t);
  const bytes = Buffer.from('SQLite format 3\0Synthetic invoice, IDR 400000');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const name = 'billku-2026-12-02T15-00-00-000Z-' + sha + '.db';
  function collect({ dir }) {
    const location = path.join(dir, name);
    fs.writeFileSync(location, bytes);
    return location;
  }
  const result = await encryptedBackup(options, collect);
  assert.equal(path.basename(result.file), name + '.cms');
  const cipher = fs.readFileSync(result.file);
  assert.equal(cipher.includes(bytes), false);
  assert.equal(result.sha256, createHash('sha256').update(cipher).digest('hex'));
  assert.deepEqual(fs.readdirSync(options.scratch), []);
  assert.deepEqual(fs.readdirSync(options.output), [name + '.cms']);
  const decrypt = source => openssl(['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', source,
    '-inkey', 'test.pfx', '-passin', 'stdin'], password + '\n');
  assert.deepEqual(decrypt(path.relative(dir, result.file)), bytes);
  const changed = Buffer.from(cipher);
  const position = changed.indexOf(Buffer.from([0x04, 0x10]), changed.length - 48);
  assert.notEqual(position, -1, 'AES-GCM authentication tag present');
  changed[position + 2] ^= 1;
  fs.writeFileSync(path.join(dir, 'changed.cms'), changed);
  assert.throws(() => decrypt('changed.cms'));
  await assert.rejects(encryptedBackup(options, collect), { code: 'EEXIST' });
  assert.deepEqual(fs.readFileSync(result.file), cipher);
});

test('an unusable public certificate prevents any database collection', async t => {
  const { options } = fixture(t);
  fs.writeFileSync(options.recipient, 'invalid');
  let calls = 0;
  await assert.rejects(encryptedBackup(options, () => { calls++; }));
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(options.output), []);
  assert.deepEqual(fs.readdirSync(options.scratch), []);
});

test('an interrupted collection cleans its plaintext and preserves previously delivered archives', async t => {
  const { options } = fixture(t);
  const previous = path.join(options.output, 'previous.cms');
  fs.writeFileSync(previous, 'older ciphertext');
  await assert.rejects(encryptedBackup(options, ({ dir }) => {
    fs.writeFileSync(path.join(dir, 'partial.db'), 'private synthetic data');
    throw Error('collection interrupted');
  }), /collection interrupted/);
  assert.deepEqual(fs.readdirSync(options.scratch), []);
  assert.deepEqual(fs.readdirSync(options.output), ['previous.cms']);
  assert.equal(fs.readFileSync(previous, 'utf8'), 'older ciphertext');
});

test('direct collection receives the selected SSH configuration without Railway service IDs', async t => {
  const { dir, options } = fixture(t);
  const sshConfig = path.join(dir, 'operator-ssh-config');
  await assert.rejects(encryptedBackup({ ...options, sshConfig }, selected => {
    assert.equal(selected.sshConfig, sshConfig);
    assert.equal(path.dirname(selected.dir), options.scratch);
    for (const key of ['project', 'environment', 'service', 'volume']) assert.equal(selected[key], undefined);
    throw Error('reached synthetic SSH collector');
  }), /reached synthetic SSH collector/);
});
