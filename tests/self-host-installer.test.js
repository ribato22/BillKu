const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const windows = process.platform === 'win32';
const shells = windows ? ['PowerShell'] : ['sh'];

for (const shell of shells) {
  test(shell + ' installs, retries safely and preserves an existing configuration', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billku-install-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, windows ? 'install.ps1' : 'install.sh');
    fs.copyFileSync(path.join(root, path.basename(script)), script);
    fs.writeFileSync(path.join(dir, windows ? 'docker.cmd' : 'docker'), windows
      ? '@"%BILLKU_TEST_NODE%" "%BILLKU_TEST_DOCKER_JS%" %*\r\n@exit /b %errorlevel%\r\n'
      : '#!/bin/sh\nexec "$BILLKU_TEST_NODE" "$BILLKU_TEST_DOCKER_JS" "$@"\n', { mode: 0o700 });
    const env = { ...process.env, BILLKU_TEST_NODE: process.execPath,
      BILLKU_TEST_DOCKER_JS: path.join(__dirname, 'fixtures', 'installer-docker.cjs') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
    env[pathKey] = dir + path.delimiter + env[pathKey];
    function engine(state) { fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify(state)); }
    function install(publicUrl) {
      const argv = windows ? ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', script] : [script];
      if (publicUrl) argv.push(windows ? '-PublicUrl' : '--public-url', publicUrl);
      const result = spawnSync(windows ? 'powershell.exe' : 'sh', argv, { cwd: root, env, encoding: 'utf8', windowsHide: true });
      assert.ifError(result.error);
      return { code: result.status, output: result.stdout + result.stderr };
    }
    const dotenv = path.join(dir, '.env');
    const starts = path.join(dir, 'starts.log');
    engine({ volume: 'billku-test' });
    assert.notEqual(install().code, 0);
    assert.equal(fs.existsSync(dotenv), false);
    engine({});
    for (const invalid of ['https://billing.example.test/path', 'https://billing.example.test:65536', 'https://billing..example.test', 'https://name@billing.example.test']) {
      assert.notEqual(install(invalid).code, 0, invalid);
    }
    assert.equal(fs.existsSync(dotenv), false);

    engine({ upExit: 1 });
    const first = install('https://billing.example.test:443');
    assert.notEqual(first.code, 0);
    assert.ok(fs.existsSync(dotenv), first.output);
    const original = fs.readFileSync(dotenv, 'utf8');
    const secret = original.match(/^JWT_SECRET=([0-9a-f]{64})$/m);
    assert.ok(secret);
    assert.ok(!first.output.includes(secret[1]));
    assert.match(original, /^BILLKU_BIND_ADDRESS=127\.0\.0\.1$/m);
    assert.match(original, /^FRONTEND_URL=https:\/\/billing\.example\.test:443$/m);
    assert.match(original, /^COOKIE_SECURE=true$/m);
    if (!windows) assert.equal(fs.statSync(dotenv).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('.env.install.')).length, 0);
    fs.appendFileSync(dotenv, '# existing owner configuration\n');
    const preserved = fs.readFileSync(dotenv, 'utf8');
    engine({ volume: 'billku-test', container: fs.realpathSync(dir) });
    const retry = install();
    assert.equal(retry.code, 0, retry.output);
    assert.equal(fs.readFileSync(dotenv, 'utf8'), preserved);
    const count = fs.readFileSync(starts, 'utf8');
    engine({ volume: 'different-project' });
    assert.notEqual(install().code, 0);
    engine({ container: path.join(dir, 'different-checkout') });
    assert.notEqual(install().code, 0);
    assert.equal(fs.readFileSync(dotenv, 'utf8'), preserved);
    engine({});
    const example = 'JWT_SECRET=change-this-to-a-secure-random-string\n';
    fs.writeFileSync(dotenv, example);
    assert.notEqual(install().code, 0);
    assert.equal(fs.readFileSync(dotenv, 'utf8'), example);
    assert.equal(fs.readFileSync(starts, 'utf8'), count);
    fs.unlinkSync(dotenv);
    const fresh = install();
    assert.equal(fresh.code, 0, fresh.output);
    const local = fs.readFileSync(dotenv, 'utf8');
    assert.match(local, /^FRONTEND_URL=http:\/\/localhost:4001$/m);
    assert.match(local, /^COOKIE_SECURE=false$/m);
    assert.ok(!local.includes(secret[1]));
  });
}
