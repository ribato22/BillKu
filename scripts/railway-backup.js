const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, stripVTControlCharacters } = require('node:util');

function railway(args, env) {
  const cli = process.env.BILLKU_RAILWAY_CLI || (process.platform === 'win32' ? 'railway.exe' : 'railway');
  return execFileSync(cli, args, {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30 * 60 * 1000,
  });
}

function backup(options, run = railway, execSsh = execFileSync) {
  const { dir, project, environment, service, volume, sshConfig } = options;
  const direct = sshConfig !== undefined;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const ids = [project, environment, service, volume];
  if (direct) {
    if (!sshConfig || !path.isAbsolute(sshConfig) || ids.some(id => id !== undefined)) {
      throw Error('Direct SSH takes an absolute --ssh-config as its only Railway target selector.');
    }
    const stat = fs.lstatSync(sshConfig);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o022) !== 0)) {
      throw Error('Use a regular, operator-controlled SSH configuration file.');
    }
  } else if (!ids.every(id => typeof id === 'string' && uuid.test(id))) {
    throw Error('Provide explicit Railway project, environment, service and volume UUIDs.');
  }
  if (!dir || !path.isAbsolute(dir)) throw Error('Provide an existing private destination directory using an absolute path.');
  const dest = path.resolve(dir);
  const stat = fs.lstatSync(dest);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw Error('The destination must be a private directory (on POSIX use mode 0700).');
  }

  const target = ['--project', project, '--environment', environment, '--service', service];
  const name = 'billku-tmp-' + randomUUID() + '.db';
  const remote = '/app/data/' + name;
  const scratch = fs.mkdtempSync(path.join(dest, '.billku-download-'));
  const privateEnv = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, SQLITE_TMPDIR: scratch };
  const download = path.join(scratch, 'download.db');
  function remoteCommand(command, outputFd) {
    if (!direct) return run(['ssh', ...target, '--', ...command], privateEnv);
    return execSsh(process.platform === 'win32' ? 'ssh.exe' : 'ssh', [
      '-F', sshConfig, '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
      '-o', 'ClearAllForwardings=yes', '-o', 'HostName=ssh.railway.com', 'billku-backup', ...command,
    ], { env: privateEnv, encoding: outputFd === undefined ? 'utf8' : null, stdio: ['ignore', outputFd ?? 'pipe', 'pipe'],
      windowsHide: true, timeout: 30 * 60 * 1000 });
  }
  let created = false;
  let stage = 'Remote snapshot';
  try {
    const output = remoteCommand(['node', '/app/prisma/sqlite-snapshot.js', 'create', '/app/data/billku.db', remote]);
    created = true;
    const line = stripVTControlCharacters(output).split(/\r?\n/).find(s => s.trim().endsWith('  ' + name));
    const [sha] = (line || '').trim().split(/\s+/);
    if (!/^[a-f0-9]{64}$/.test(sha) || line.trim() !== sha + '  ' + name) throw Error('Invalid checksum output.');

    stage = direct ? 'SSH download' : 'Volume download';
    if (direct) {
      const fd = fs.openSync(download, 'wx', 0o600);
      try { remoteCommand(['cat', '--', remote], fd); }
      finally { fs.closeSync(fd); }
    } else {
      run(['volume', ...target, 'files', '--volume', volume, 'download', '/' + name, download, '--json'], privateEnv);
    }
    stage = 'Local restore verification';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archive = path.join(dest, 'billku-' + stamp + '-' + sha + '.db');
    // restore verifies the downloaded bytes and SQLite tables in a temporary file and publishes via a no-clobber hard link.
    execFileSync(process.execPath, [path.join(__dirname, '../prisma/sqlite-snapshot.js'), 'restore', download, archive, sha], {
      env: privateEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    return archive;
  } catch {
    throw Error(stage + ' failed. Check the destination, connection, source mount and available disk space.' +
      (created ? '' : ' If SSH was interrupted, inspect the exact path ' + remote + ' on the selected API volume.'));
  } finally {
    try {
      if (created) {
        // Clean up through the same API service that created the file, even if the download volume ID was wrong.
        remoteCommand(['rm', '-f', '--', remote]);
      }
    } catch {
      process.emitWarning('Remote cleanup failed. Inspect the exact path ' + remote + ' on the selected API volume.');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

if (require.main === module) {
  try {
    const args = parseArgs({ options: {
      dir: { type: 'string' }, project: { type: 'string' }, environment: { type: 'string' },
      service: { type: 'string' }, volume: { type: 'string' }, 'ssh-config': { type: 'string' },
    } });
    console.log('Verified archive:', backup({ ...args.values, sshConfig: args.values['ssh-config'] }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { backup };
