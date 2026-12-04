const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = readFileSync(path.join(__dirname, '../ops/google-cloud-backup/Code.gs'), 'utf8');
const manifest = require('../ops/google-cloud-backup/appsscript.json');
const date = new Date('2026-12-04T02:00:20+07:00');
const fingerprint = Array(32).fill('AB').join(':');
const name = 'billku-2026-12-03T19-00-10-000Z-' + 'e'.repeat(64) + '.db.cms';

function harness() {
  const store = new Map(Object.entries({
    BILLKU_PARENT_ID: 'parent-folder',
    BILLKU_FOLDER_ID: 'folder',
    BILLKU_RECIPIENT_FINGERPRINT: fingerprint,
  }));
  const props = {
    getProperty: k => store.get(k) || null, setProperty: (k, v) => store.set(k, v),
    getKeys: () => [...store.keys()], deleteProperty: k => store.delete(k),
  };
  const bytes = [1, 2, 3, 4];
  const sha = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  const owner = {ownedByMe: true, shared: false, trashed: false, permissions: [{type: 'user', role: 'owner'}]};
  const drive = new Map([['folder', {id: 'folder', ...owner, parents: ['parent-folder'],
    mimeType: 'application/vnd.google-apps.folder', appProperties: {billkuRole: 'backup-folder'}}]]);
  const stats = {posts: 0, uploads: 0, monitors: 0, waits: []};
  const flags = {};
  const triggers = [];
  const createTrigger = handler => {
    const builder = {timeBased: () => builder, at: () => builder, everyHours: () => builder,
      after: ms => { assert.equal(ms, 60000); return builder; },
      create: () => {
        const id = String(triggers.length + 1);
        const trigger = {getHandlerFunction: () => handler, getUniqueId: () => id};
        triggers.push(trigger);
        return trigger;
      }};
    return builder;
  };
  let now = date;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    static now() { return now.getTime(); }
  }
  const context = vm.createContext({
    console: {log() {}, error() {}}, Date: Clock,
    PropertiesService: {getScriptProperties: () => props},
    LockService: {getScriptLock: () => ({tryLock: () => true, waitLock() {}, releaseLock() {}})},
    ScriptApp: {
      getIdentityToken: () => 'header.' + Buffer.from(JSON.stringify({aud:'app', sub:'owner', exp:now.getTime()/1000 + 3600})).toString('base64url') + '.sig',
      getProjectTriggers: () => triggers.slice(), newTrigger: createTrigger, deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
    },
    Drive: {Files: {
      get(id) { if (!drive.has(id)) throw Error('File not found: ' + id); return drive.get(id); },
      generateIds: () => ({ids: ['reserved-' + (stats.uploads + 1)]}),
      create(meta) {
        if (drive.has(meta.id)) throw Error('409 File already exists');
        stats.uploads++;
        drive.set(meta.id, {...meta, ...owner, sha256Checksum: flags.tamper ? 'f'.repeat(64) : sha,
          size: String(bytes.length), createdTime: now.toISOString()});
        if (flags.loseResponse) throw Error('lost response');
        return {id: meta.id};
      },
    }},
    Utilities: {
      sleep: ms => stats.waits.push(ms),
      base64DecodeWebSafe: b => Buffer.from(b, 'base64url'), newBlob: b => ({getDataAsString: () => b.toString()}),
      DigestAlgorithm: {SHA_256:'sha256'}, computeDigest: (alg, b) => [...createHash(alg).update(Buffer.from(b)).digest()],
    },
    UrlFetchApp: {fetch(url, options) {
      stats.posts++;
      assert.equal(url, 'https://web-production-f92324ef.up.railway.app/api/v1/operations/cloud-backup');
      assert.equal(options.followRedirects, false);
      assert.equal(options.method, 'post');
      assert.match(options.headers.Authorization, /^Bearer header\./);
      const status = flags.responses?.shift() ?? flags.apiCode ?? 200;
      if (status instanceof Error) throw status;
      return {getResponseCode: () => status, getAllHeaders: () => ({
        'X-BillKu-Backup-SHA256': sha, 'X-BillKu-Backup-Name': flags.name || name,
        'X-BillKu-Recipient-Fingerprint': fingerprint, 'Content-Type':'application/pkcs7-mime',
        'Content-Length': String(bytes.length),
      }), getBlob: () => ({setName() {return this;}, getBytes: () => bytes})};
    }},
    billkuMonitor: () => {
      stats.monitors++;
      if (flags.monitorFailure) throw Error('monitor unavailable');
      if (flags.alert) throw Object.assign(Error('Usage reached 80%'), {name:'BillKuUsageAlert'});
    },
  });
  vm.runInContext(code, context);
  return {context, drive, store, stats, flags, triggers, setNow: time => { now = new Date(time); }};
}

test('clock uses Jakarta date and schedules 02:00 then 02:20 through the UTC date boundary', () => {
  const {context} = harness();
  for (const [daytime, target] of [['01:59:59','2026-12-04T02:00'],['02:00:00','2026-12-04T02:20'],['02:20:36','2026-12-05T02:00']]) {
    const clock = context.bkClock_(new Date('2026-12-04T' + daytime + '+07:00'));
    assert.equal(clock.day, '2026-12-04');
    assert.equal(clock.next, Date.parse(target + ':00+07:00'));
  }
  assert.equal(manifest.timeZone, 'Asia/Jakarta');
  assert.equal(manifest.oauthScopes.filter(s => s.includes('auth/drive')).join(','), 'https://www.googleapis.com/auth/drive.file');
});

test('a lost Drive reply retries the reserved ID, checks checksum and reuses the exact cloud file', () => {
  const {context, store, stats, flags} = harness();
  flags.loseResponse = true;
  assert.throws(() => context.runBillKuBackupNow(), /lost response/);
  assert.equal(store.has('BILLKU_BACKUP_DAY'), false);
  flags.loseResponse = false;
  const receipt = context.runBillKuBackupNow();
  assert.equal(receipt.id, 'reserved-1');
  assert.equal(receipt.receivedAt, date.toISOString());
  assert.equal(context.runBillKuBackupNow().id, receipt.id);
  assert.equal(stats.posts, 1);
  assert.equal(stats.uploads, 1);
});

test('private parent and server certificate metadata are verified before accepting a file', () => {
  const {context, drive, store, stats} = harness();
  drive.get('folder').parents = ['unapproved-parent'];
  assert.throws(() => context.runBillKuBackupNow(), /approved/);
  drive.get('folder').parents = ['parent-folder'];
  drive.get('folder').permissions.push({type:'user',role:'reader'});
  assert.throws(() => context.runBillKuBackupNow(), /permissions/);
  assert.equal(stats.posts, 0);
  drive.get('folder').permissions.pop();
  store.set('BILLKU_RECIPIENT_FINGERPRINT', Array(32).fill('EF').join(':'));
  assert.throws(() => context.runBillKuBackupNow(), /headers/);
  assert.equal(store.has('BILLKU_BACKUP_DAY'), false);
  assert.equal(stats.uploads, 0);
});

test('a cold proxy or interrupted connection retries the backup request and uploads once', () => {
  for (const failure of [500, 502, 503, 504, new Error('Connection reset')]) {
    const {context, flags, stats, store} = harness();
    flags.responses = [failure, 200];
    context.billkuCloudTick();
    assert.equal(store.get('BILLKU_BACKUP_DAY'), '2026-12-04');
    assert.deepEqual(stats.waits, [5000]);
    assert.equal(stats.posts, 2);
    assert.equal(stats.uploads, 1);
  }
});

test('retry exhaustion leaves the daily slot available; unauthorized responses fail immediately', () => {
  for (const [status, waits] of [[503, [5000, 15000]], [401, []], [403, []]]) {
    const {context, flags, stats, store} = harness();
    flags.apiCode = status;
    assert.throws(() => context.runBillKuBackupNow(), new RegExp('HTTP ' + status));
    assert.deepEqual(stats.waits, waits);
    assert.equal(stats.posts, waits.length + 1);
    assert.equal(stats.uploads, 0);
    assert.equal(store.has('BILLKU_SLOT_2026-12-04'), false);
    assert.equal(store.has('BILLKU_BACKUP_DAY'), false);
  }
});

test('server redirect, early snapshot and Drive checksum mismatch leave receipt unacknowledged', () => {
  const {context, flags, store, stats} = harness();
  flags.apiCode = 302;
  assert.throws(() => context.runBillKuBackupNow(), /302/);
  flags.apiCode = 200;
  flags.name = name.replace('19-00-10', '18-59-10');
  assert.throws(() => context.runBillKuBackupNow(), /timestamp/);
  delete flags.name;
  flags.tamper = true;
  assert.throws(() => context.runBillKuBackupNow(), /mismatch/);
  assert.throws(() => context.runBillKuBackupNow(), /mismatch/);
  assert.equal(stats.uploads, 1);
  assert.equal(store.has('BILLKU_BACKUP_DAY'), false);
});

test('cloud clock avoids early runs, installs the next wake before working and isolates monitor failures', () => {
  const {context, setNow, flags, stats, store, triggers} = harness();
  setNow('2026-12-04T01:59:11+07:00');
  context.installBillKuSchedule();
  context.installBillKuSchedule();
  context.billkuCloudTick();
  assert.equal(triggers.length, 2);
  assert.equal(stats.posts, 0);
  setNow('2026-12-04T02:21:00+07:00');
  flags.apiCode = 503;
  assert.throws(() => context.billkuCloudWatch(), /backup/);
  assert.equal(stats.monitors, 1);
  assert.equal(store.get('BILLKU_MONITOR_DAY'), '2026-12-04');
  flags.apiCode = 200;
  context.billkuCloudWatch();
  assert.equal(store.get('BILLKU_BACKUP_DAY'), '2026-12-04');
  assert.equal(stats.monitors, 1);
});

test('usage threshold is reported once and temporary failures retry without a second backup', () => {
  const {context, setNow, flags, stats, store} = harness();
  setNow('2026-12-04T02:21:00+07:00');
  flags.monitorFailure = true;
  assert.throws(() => context.billkuCloudTick(), /monitor/);
  assert.equal(store.has('BILLKU_MONITOR_DAY'), false);
  flags.monitorFailure = false;
  flags.alert = true;
  assert.throws(() => context.billkuCloudWatch(), /Usage reached 80%/);
  assert.equal(store.get('BILLKU_MONITOR_DAY'), '2026-12-04');
  context.billkuCloudWatch();
  assert.equal(stats.monitors, 2);
  assert.equal(stats.uploads, 1);
});

test('only the one-time cloud trigger can deliver the distinct test archive and preserve the daily job', () => {
  const {context, setNow, stats, store, triggers} = harness();
  const job = context.scheduleBillKuBackupTest();
  assert.equal(context.scheduleBillKuBackupTest().trigger, job.trigger);
  assert.equal(triggers.length, 1);
  assert.throws(() => context.billkuBackupTestTrigger(), /scheduleBillKuBackupTest/);
  assert.equal(stats.posts, 0);
  setNow('2026-12-04T02:02:00+07:00');
  const receipt = context.billkuBackupTestTrigger({triggerUid: job.trigger});
  assert.equal(receipt.mode, 'trigger-test');
  assert.equal(store.has('BILLKU_BACKUP_DAY'), false);
  assert.equal(context.scheduleBillKuBackupTest().receipt.id, receipt.id);
  assert.equal(context.billkuBackupTestTrigger({triggerUid: job.trigger}).id, receipt.id);
  assert.equal(stats.uploads, 1);
  context.billkuCloudWatch();
  assert.equal(stats.uploads, 2);
  assert.equal(store.get('BILLKU_BACKUP_DAY'), '2026-12-04');
});
