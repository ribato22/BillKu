const { execFileSync } = require('node:child_process');
const { renameSync, writeFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { encryptedBackup } = require('./encrypted-railway-backup');

async function createCloudBackup(directory) {
  const source = process.env.DATABASE_URL?.replace(/^file:/, '');
  if (!process.env.DATABASE_URL?.startsWith('file:') || !source || !isAbsolute(source)) {
    throw Error('Cloud backup requires an absolute SQLite database path.');
  }
  const recipient = join(directory, 'recipient.cer');
  writeFileSync(recipient, Buffer.from(process.env.BILLKU_CLOUD_BACKUP_CERT, 'base64'), { flag: 'wx', mode: 0o600 });
  return encryptedBackup({ scratch: directory, output: directory, recipient }, ({ dir }) => {
    const staging = join(dir, 'snapshot.db');
    const snapshotTool = join(__dirname, '../prisma/sqlite-snapshot.js');
    const result = execFileSync(process.execPath, [snapshotTool, 'create', source, staging], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const match = /^([a-f0-9]{64}) {2}snapshot\.db$/.exec(result.trim());
    if (!match) throw Error('Missing checksum for the verified snapshot.');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archive = join(dir, 'billku-' + stamp + '-' + match[1] + '.db');
    renameSync(staging, archive);
    return archive;
  });
}

createCloudBackup(process.argv[2]).then(result => console.log(JSON.stringify(result))).catch(() => {
  process.stderr.write('Encrypted cloud snapshot failed.\n');
  process.exitCode = 1;
});
