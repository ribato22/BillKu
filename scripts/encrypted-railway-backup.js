const { execFileSync } = require('node:child_process');
const { X509Certificate, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { backup } = require('./railway-backup');

function privateDirectory(dir) {
  if (!dir || !path.isAbsolute(dir)) throw Error('Provide an absolute path to an existing private directory.');
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw Error('The scratch and output directories must be private. On POSIX use mode 0700.');
  }
  return dir;
}

async function encryptedBackup({ scratch, output, recipient, project, environment, service, volume, sshConfig }, collect = backup) {
  privateDirectory(scratch);
  privateDirectory(output);
  const cert = new X509Certificate(fs.readFileSync(recipient));
  if (cert.publicKey.asymmetricKeyType !== 'rsa' || cert.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw Error('Use an RSA recipient certificate of at least 2048 bits.');
  }
  const now = Date.now();
  if (now < Date.parse(cert.validFrom) || now >= Date.parse(cert.validTo)) throw Error('The recipient certificate is outside its validity period.');

  const collection = fs.mkdtempSync(path.join(scratch, '.billku-plaintext-'));
  let delivery;
  try {
    // Normalize PEM/DER public certificates; only the public key is needed for collection.
    const publicFile = path.join(collection, 'recipient.pem');
    fs.writeFileSync(publicFile, cert.toString(), { mode: 0o600 });
    const snapshot = collect({ dir: collection, project, environment, service, volume, sshConfig });
    const name = path.basename(snapshot);
    if (path.dirname(snapshot) !== collection || !/^billku-[\dTZ-]+-[a-f0-9]{64}\.db$/.test(name)) {
      throw Error('The collector returned an unexpected snapshot path.');
    }
    delivery = fs.mkdtempSync(path.join(output, '.billku-ciphertext-'));
    const staged = path.join(delivery, 'backup.cms');
    const input = fs.openSync(snapshot, 'r');
    try {
      const ciphertext = fs.openSync(staged, 'wx', 0o600);
      try {
        execFileSync(process.env.BILLKU_OPENSSL || 'openssl', [
          'cms', '-encrypt', '-binary', '-stream', '-outform', 'DER', '-aes-256-gcm',
          '-recip', path.basename(publicFile), '-keyopt', 'rsa_padding_mode:oaep',
          '-keyopt', 'rsa_oaep_md:sha256', '-keyopt', 'rsa_mgf1_md:sha256',
        ], { cwd: collection, windowsHide: true, stdio: [input, ciphertext, 'pipe'] });
      } finally {
        fs.closeSync(ciphertext);
      }
    } finally {
      fs.closeSync(input);
    }
    const checksum = createHash('sha256');
    for await (const chunk of fs.createReadStream(staged)) checksum.update(chunk);
    const file = path.join(output, name + '.cms');
    fs.linkSync(staged, file);
    return { file, bytes: fs.statSync(file).size, sha256: checksum.digest('hex'), recipientFingerprint: cert.fingerprint256 };
  } finally {
    try {
      fs.rmSync(collection, { recursive: true, force: true });
    } finally {
      if (delivery) fs.rmSync(delivery, { recursive: true, force: true });
    }
  }
}

if (require.main === module) {
  const options = Object.fromEntries(['scratch', 'output', 'recipient', 'project', 'environment', 'service', 'volume', 'ssh-config']
    .map(name => [name, { type: 'string' }]));
  const { 'ssh-config': sshConfig, ...values } = parseArgs({ options }).values;
  encryptedBackup({ ...values, sshConfig })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { encryptedBackup };
