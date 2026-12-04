const BK_API = 'https://web-production-f92324ef.up.railway.app/api/v1/operations/cloud-backup';
const BK_FOLDER_TYPE = 'application/vnd.google-apps.folder';
const BK_FIELDS = 'id,name,mimeType,parents,ownedByMe,shared,trashed,permissions(type,role),appProperties,size,sha256Checksum,createdTime';

function bkConfig_() {
  const p = PropertiesService.getScriptProperties();
  const parent = p.getProperty('BILLKU_PARENT_ID') || '';
  const fingerprint = p.getProperty('BILLKU_RECIPIENT_FINGERPRINT') || '';
  if (!/^[A-Za-z0-9_-]{8,}$/.test(parent) || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) {
    throw Error('Set BILLKU_PARENT_ID and BILLKU_RECIPIENT_FINGERPRINT from the verified operator configuration.');
  }
  return {p, parent, fingerprint};
}

function bkIdentity_() {
  const token = ScriptApp.getIdentityToken();
  if (!token) throw Error('Google OpenID consent is required.');
  const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(token.split('.')[1])).getDataAsString());
  if (!claims.aud || !claims.sub || claims.exp <= Date.now() / 1000) throw Error('Invalid Google identity.');
  return {token, audience: claims.aud, subject: claims.sub};
}

function bkOwnerOnly_(f) {
  const acl = f.permissions || [];
  if (f.ownedByMe !== true || f.shared === true || f.trashed !== false || acl.length !== 1 ||
      acl[0].type !== 'user' || acl[0].role !== 'owner') throw Error('Drive ownership or permissions check failed.');
}

function bkFolder_(cfg, requireParent) {
  const id = cfg.p.getProperty('BILLKU_FOLDER_ID');
  if (!id) throw Error('Run setupBillKuCloud first.');
  const folder = Drive.Files.get(id, {fields: BK_FIELDS});
  bkOwnerOnly_(folder);
  if (folder.mimeType !== BK_FOLDER_TYPE || folder.appProperties?.billkuRole !== 'backup-folder') {
    throw Error('Expected the backup folder created by this script.');
  }
  if (requireParent && (folder.parents?.length !== 1 || folder.parents[0] !== cfg.parent)) {
    throw Error('Move the private Otomatis folder into the approved BillKu Backups parent before continuing.');
  }
  return folder;
}

// An operator moves this app-created folder into BillKu Backups once using their existing Drive access.
function setupBillKuCloud() {
  const cfg = bkConfig_();
  const identity = bkIdentity_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (!cfg.p.getProperty('BILLKU_FOLDER_ID')) {
      const found = Drive.Files.list({q: "trashed = false and appProperties has { key='billkuRole' and value='backup-folder' }",
        fields: 'files(id),nextPageToken', pageSize: 2});
      if (found.nextPageToken || found.files?.length > 1) throw Error('Multiple BillKu backup folders found.');
      const folder = found.files?.[0] || Drive.Files.create(
        {name: 'Otomatis', mimeType: BK_FOLDER_TYPE, appProperties: {billkuRole: 'backup-folder'}}, null, {fields: 'id'});
      cfg.p.setProperty('BILLKU_FOLDER_ID', folder.id);
    }
    const folder = bkFolder_(cfg, false);
    const info = {folderId: folder.id, audience: identity.audience, subject: identity.subject};
    console.log(JSON.stringify(info));
    return info;
  } finally { lock.releaseLock(); }
}

function bkClock_(date) {
  // Jakarta has UTC+7 throughout the year.
  const local = new Date(date.getTime() + 7 * 3600000);
  const day = local.toISOString().slice(0, 10);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const atTwo = Date.parse(day + 'T02:00:00+07:00');
  const next = minutes < 120 ? atTwo : minutes < 140 ? atTwo + 1200000 : atTwo + 86400000;
  return {day, minutes, atTwo, next};
}

function bkNextWake_(cfg, now, firedId) {
  const next = bkClock_(now).next;
  const triggers = ScriptApp.getProjectTriggers();
  const saved = JSON.parse(cfg.p.getProperty('BILLKU_WAKE') || '{}');
  if (saved.when === next && saved.id !== firedId && triggers.some(t => t.getUniqueId() === saved.id)) return;
  const wake = ScriptApp.newTrigger('billkuCloudTick').timeBased().at(new Date(next)).create();
  cfg.p.setProperty('BILLKU_WAKE', JSON.stringify({when: next, id: wake.getUniqueId()}));
  for (const old of triggers) {
    if (old.getHandlerFunction() === 'billkuCloudTick' && old.getUniqueId() !== firedId) ScriptApp.deleteTrigger(old);
  }
}

function installBillKuSchedule() {
  const cfg = bkConfig_();
  bkFolder_(cfg, true);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'billkuCloudWatch')) {
      ScriptApp.newTrigger('billkuCloudWatch').timeBased().everyHours(1).create();
    }
    bkNextWake_(cfg, new Date());
    console.log('Installed BillKu backup at 02.00 WIB and monitoring at 02.20 WIB with hourly recovery.');
  } finally { lock.releaseLock(); }
}

function billkuCloudWatch(e) { return billkuCloudTick(e); }

function billkuCloudTick(e) {
  const cfg = bkConfig_();
  const now = new Date();
  const clock = bkClock_(now);
  const lock = LockService.getScriptLock();
  // Concurrent invocations finish the same daily work. The hourly watchdog retries interrupted tasks.
  if (!lock.tryLock(1000)) return;
  const failures = [];
  try {
    try { bkNextWake_(cfg, now, e && e.triggerUid); } catch (_) { failures.push('clock'); }
    if (clock.minutes >= 120 && cfg.p.getProperty('BILLKU_BACKUP_DAY') !== clock.day) {
      try { bkBackup_(cfg, now, false); }
      catch (err) { console.error('Backup: ' + bkSafeMessage_(err)); failures.push('backup'); }
    }
    if (clock.minutes >= 140 && cfg.p.getProperty('BILLKU_MONITOR_DAY') !== clock.day) {
      try {
        billkuMonitor();
        cfg.p.setProperty('BILLKU_MONITOR_DAY', clock.day);
      } catch (err) {
        if (err.name === 'BillKuUsageAlert') cfg.p.setProperty('BILLKU_MONITOR_DAY', clock.day);
        const detail = bkSafeMessage_(err);
        console.error('Monitor: ' + detail);
        failures.push('monitor (' + detail + ')');
      }
    }
  } finally { lock.releaseLock(); }
  if (failures.length) throw Error('BillKu cloud check incomplete: ' + failures.join(', '));
}

function bkSafeMessage_(err) {
  // Provider errors can contain request metadata. Only display short errors from our own checks.
  return err && (err.name === 'BillKuCheck' || err.name === 'BillKuUsageAlert')
    ? err.message : 'See operation status; no verified result.';
}

function bkFailed_(message) {
  const err = new Error(message);
  err.name = 'BillKuCheck';
  throw err;
}

function bkGet_(id) {
  try { return Drive.Files.get(id, {fields: BK_FIELDS}); }
  catch (err) {
    if (/\b404\b|File not found:/i.test(String(err.message))) return null;
    throw err;
  }
}

function bkValidateArchive_(f, expected, folderId) {
  bkOwnerOnly_(f);
  if (f.id !== expected.id || f.parents?.length !== 1 || f.parents[0] !== folderId ||
      f.name !== expected.name || f.appProperties?.billkuSlot !== expected.slot ||
      f.sha256Checksum !== expected.sha || Number(f.size) !== expected.bytes) {
    bkFailed_('Drive archive metadata or ciphertext checksum mismatch. The file was preserved for inspection.');
  }
  return {id: f.id, slot: expected.slot, mode: expected.mode, name: f.name, bytes: expected.bytes,
    sha256: f.sha256Checksum, receivedAt: f.createdTime, verifiedAt: new Date().toISOString()};
}

function bkRequest_() {
  const options = {method: 'post', headers: {Authorization: 'Bearer ' + bkIdentity_().token},
    followRedirects: false, muteHttpExceptions: true};
  let failure = 'Backup API connection failed.';
  // The web service can wake before the API accepts connections on the private network.
  for (const delay of [0, 5000, 15000]) {
    if (delay) Utilities.sleep(delay);
    let response;
    try { response = UrlFetchApp.fetch(BK_API, options); }
    catch (err) {
      if (!/address unavailable|connection (?:refused|reset|timed out|closed)|timed?\s*out|dns error|socket hang up|ECONN(?:RESET|REFUSED)|ETIMEDOUT/i.test(String(err.message || ''))) {
        bkFailed_('Backup API request failed.');
      }
      failure = 'Backup API connection failed.';
      continue;
    }
    const status = response.getResponseCode();
    if (status === 200) return response;
    failure = 'Backup API returned HTTP ' + status + '.';
    if (![500, 502, 503, 504].includes(status)) break;
  }
  bkFailed_(failure);
}

function bkFetch_(cfg, clock, manual) {
  const resp = bkRequest_();
  const h = {};
  for (const [key, val] of Object.entries(resp.getAllHeaders())) h[key.toLowerCase()] = String(val);
  const name = h['x-billku-backup-name'] || '';
  const match = /^billku-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{64}\.db\.cms$/.exec(name);
  if (!match || h['x-billku-recipient-fingerprint'] !== cfg.fingerprint ||
      !/^application\/pkcs7-mime(?:;|$)/i.test(h['content-type'] || '')) bkFailed_('Invalid encrypted backup headers.');
  const stamp = Date.parse(match[1] + ':' + match[2] + ':' + match[3] + '.' + match[4] + 'Z');
  if (!Number.isFinite(stamp) || bkClock_(new Date(stamp)).day !== clock.day ||
      ((!manual || clock.minutes >= 120) && stamp < clock.atTwo) || stamp > Date.now() + 60000) {
    bkFailed_('Snapshot timestamp is outside the requested backup interval.');
  }
  const blob = resp.getBlob().setName(name);
  const bytes = blob.getBytes();
  const sha = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(n => (n & 255).toString(16).padStart(2, '0')).join('');
  if (!bytes.length || sha !== h['x-billku-backup-sha256'] || (h['content-length'] && bytes.length !== Number(h['content-length']))) {
    bkFailed_('Backup response length or ciphertext checksum mismatch.');
  }
  return {blob, name, sha, bytes: bytes.length};
}

function bkBackup_(cfg, now, manual, triggerTest) {
  const clock = bkClock_(now);
  const folder = bkFolder_(cfg, true);
  const early = manual && clock.minutes < 120;
  const slot = clock.day + (triggerTest ? '-trigger-test' : early ? '-before-0200' : '');
  const key = 'BILLKU_SLOT_' + slot;
  let expected = JSON.parse(cfg.p.getProperty(key) || 'null');
  let file = expected && bkGet_(expected.id);
  if (!file) {
    const archive = bkFetch_(cfg, clock, manual);
    const id = expected?.id || Drive.Files.generateIds({count: 1, space: 'drive'}).ids[0];
    const mode = triggerTest ? 'trigger-test' : manual ? 'manual' : 'scheduled';
    expected = {id, slot, mode, name: archive.name, bytes: archive.bytes, sha: archive.sha};
    // Persist the reserved Drive ID before transmitting bytes. A retry reads the same Drive object after a lost response.
    cfg.p.setProperty(key, JSON.stringify(expected));
    Drive.Files.create({id, name: archive.name, parents: [folder.id], appProperties: {billkuSlot: slot}},
      archive.blob, {fields: 'id'});
    file = bkGet_(id);
    if (!file) bkFailed_('Uploaded archive is not yet visible in Drive.');
  }
  const receipt = bkValidateArchive_(file, expected, folder.id);
  cfg.p.setProperty('BILLKU_BACKUP_RECEIPT', JSON.stringify(receipt));
  if (!early && !triggerTest) cfg.p.setProperty('BILLKU_BACKUP_DAY', clock.day);
  // Old receipts live in Drive, retaining the two most recent scheduling days is sufficient for retry.
  const cutoff = new Date(clock.atTwo - 2 * 86400000).toISOString().slice(0, 10);
  for (const k of cfg.p.getKeys()) {
    if (k.startsWith('BILLKU_SLOT_') && k.substring(12, 22) < cutoff) cfg.p.deleteProperty(k);
  }
  console.log(JSON.stringify(receipt));
  return receipt;
}

function runBillKuBackupNow() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return bkBackup_(bkConfig_(), new Date(), true); }
  finally { lock.releaseLock(); }
}

function lastBillKuBackupReceipt() {
  const receipt = JSON.parse(PropertiesService.getScriptProperties().getProperty('BILLKU_BACKUP_RECEIPT') || 'null');
  console.log(JSON.stringify(receipt));
  return receipt;
}

function scheduleBillKuBackupTest() {
  const cfg = bkConfig_();
  bkFolder_(cfg, true);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const key = 'BILLKU_TRIGGER_TEST';
    const prior = JSON.parse(cfg.p.getProperty(key) || '{}');
    const triggers = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'billkuBackupTestTrigger');
    if (prior.receipt || (prior.status === 'pending' && Date.now() < prior.due + 15 * 60000 &&
        triggers.some(t => t.getUniqueId() === prior.trigger))) {
      console.log(JSON.stringify(prior));
      return prior;
    }
    for (const t of triggers) ScriptApp.deleteTrigger(t);
    const trigger = ScriptApp.newTrigger('billkuBackupTestTrigger').timeBased().after(60000).create();
    const pending = {status: 'pending', trigger: trigger.getUniqueId(), due: Date.now() + 60000};
    cfg.p.setProperty(key, JSON.stringify(pending));
    console.log(JSON.stringify(pending));
    return pending;
  } finally { lock.releaseLock(); }
}

function billkuBackupTestTrigger(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const cfg = bkConfig_();
    const key = 'BILLKU_TRIGGER_TEST';
    const job = JSON.parse(cfg.p.getProperty(key) || '{}');
    if (!e || !e.triggerUid || String(e.triggerUid) !== job.trigger) throw Error('Run scheduleBillKuBackupTest from the editor.');
    if (job.receipt) return job.receipt;
    try {
      job.receipt = bkBackup_(cfg, new Date(), true, true);
      job.status = 'verified';
    } catch (err) {
      job.status = 'failed';
      throw err;
    } finally { cfg.p.setProperty(key, JSON.stringify(job)); }
    return job.receipt;
  } finally { lock.releaseLock(); }
}
