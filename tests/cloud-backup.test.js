const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, sign, X509Certificate } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
require('reflect-metadata');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');

test('the cloud backup route verifies its caller and returns a recoverable, retryable CMS archive', async t => {
  const { CloudBackupController } = require('../dist/src/cloud-backup/cloud-backup.controller');
  const { OAuth2Client } = require('google-auth-library');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'billku-cloud-test-'));
  const openssl = args => execFileSync(process.env.BILLKU_OPENSSL || 'openssl', args, { cwd: temp, stdio: 'pipe' });
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=synthetic',
    '-keyout', 'test.key', '-out', 'test.pem']);
  const pem = fs.readFileSync(path.join(temp, 'test.pem'), 'utf8');
  const signingKey = fs.readFileSync(path.join(temp, 'test.key'));
  const keyId = 'synthetic-key';
  t.mock.method(OAuth2Client.prototype, 'getFederatedSignonCertsAsync',
    async () => ({ certs: { [keyId]: pem }, format: 'PEM' }));
  const env = ['BILLKU_CLOUD_BACKUP_AUDIENCE', 'BILLKU_CLOUD_BACKUP_SUBJECT', 'BILLKU_CLOUD_BACKUP_CERT', 'DATABASE_URL'];
  const previous = Object.fromEntries(env.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const databaseFile = path.join(temp, 'source.db');
  const db = new DatabaseSync(databaseFile);
  db.exec('PRAGMA journal_mode=WAL');
  for (const table of ['users', 'businesses', 'customers', 'invoices', 'payments']) {
    db.exec('CREATE TABLE ' + table + ' (n INTEGER PRIMARY KEY)');
  }
  db.exec('INSERT INTO invoices VALUES (12500)');
  process.env.DATABASE_URL = 'file:' + databaseFile;
  delete process.env.BILLKU_CLOUD_BACKUP_AUDIENCE;
  class TestModule {}
  Module({ controllers: [CloudBackupController] })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const url = (await app.getUrl()) + '/api/v1/operations/cloud-backup';
  const request = token => fetch(url, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {} });
  assert.equal((await request()).status, 404);
  const audience = 'synthetic.apps.googleusercontent.com';
  const subject = '100000001';
  process.env.BILLKU_CLOUD_BACKUP_AUDIENCE = audience;
  process.env.BILLKU_CLOUD_BACKUP_SUBJECT = subject;
  process.env.BILLKU_CLOUD_BACKUP_CERT = new X509Certificate(pem).raw.toString('base64');
  const now = Math.floor(Date.now() / 1000);
  function token(overrides = {}) {
    const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const claims = { iss: 'https://accounts.google.com', aud: audience, sub: subject, iat: now, exp: now + 1800, ...overrides };
    const signed = b64({ alg: 'RS256', kid: keyId }) + '.' + b64(claims);
    return signed + '.' + sign('RSA-SHA256', Buffer.from(signed), signingKey).toString('base64url');
  }
  const parts = token().split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  for (const invalid of [null, 'bogus', parts.join('.'), token({ aud: 'other-client' }), token({ sub: 'another-owner' }),
    token({ iss: 'https://another.example' }), token({ iat: now - 1000, exp: now - 5 })]) {
    assert.equal((await request(invalid)).status, 401);
  }
  process.env.DATABASE_URL = 'file:' + path.join(temp, 'missing.db');
  assert.equal((await request(token())).status, 503);
  process.env.DATABASE_URL = 'file:' + databaseFile;
  const [first, retry] = await Promise.all([request(token()), request(token())]);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const cipher = Buffer.from(await first.arrayBuffer());
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()), cipher);
  assert.match(first.headers.get('content-type'), /^application\/pkcs7-mime/);
  assert.equal(Number(first.headers.get('content-length')), cipher.length);
  assert.equal(first.headers.get('x-billku-recipient-fingerprint'), new X509Certificate(pem).fingerprint256);
  assert.equal(first.headers.get('x-billku-backup-sha256'), createHash('sha256').update(cipher).digest('hex'));
  const name = first.headers.get('x-billku-backup-name');
  assert.match(name, /^billku-[\dTZ-]+-[a-f0-9]{64}\.db\.cms$/);
  fs.writeFileSync(path.join(temp, 'test.cms'), cipher);
  openssl(['cms', '-decrypt', '-inform', 'DER', '-in', 'test.cms', '-inkey', 'test.key', '-out', 'restored.db']);
  const restored = path.join(temp, 'restored.db');
  assert.ok(name.endsWith(createHash('sha256').update(fs.readFileSync(restored)).digest('hex') + '.db.cms'));
  const check = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(check.prepare('SELECT n FROM invoices').get().n, 12500);
    assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { check.close(); }
});
