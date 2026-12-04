const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const source = readFileSync(path.join(__dirname, '../ops/google-cloud-backup/RailwayUsage.gs'), 'utf8');

function fixture({ usage = 0, amount = 0, denied = '', forbidden = false, noMetrics = false, scope, projectWorkspace = 'w',
  projectGB = 1, projectedGB = 2, restrictWorkspace = false } = {}) {
  const config = new Map(Object.entries({
    RAILWAY_CLIENT_ID: 'client', RAILWAY_REFRESH_TOKEN: 'old-for-test',
    RAILWAY_WORKSPACE_ID: 'w', RAILWAY_PROJECT_ID: 'p', RAILWAY_FREE_QUOTA_USD: '5'
  }));
  const store = {getProperty: key => config.get(key), setProperty: (k, v) => config.set(k, v)};
  const logs = [];
  const requests = [];
  let locked = false;
  const context = vm.createContext({
    console: {log: line => logs.push(line)},
    PropertiesService: {getScriptProperties: () => store},
    LockService: {getUserLock: () => ({
      waitLock() { assert.equal(locked, false); locked = true; },
      releaseLock() { assert.equal(locked, true); locked = false; }
    })},
    UrlFetchApp: { fetch(url, options) {
      requests.push(url);
      assert.equal(options.followRedirects, false);
      let body;
      if (url.endsWith('/oauth/token')) {
        assert.equal(locked, true);
        assert.equal(options.payload.grant_type, 'refresh_token');
        body = {access_token: 'access-for-test', refresh_token: 'new-for-test',
          scope: scope || 'openid offline_access workspace:viewer'};
      } else {
        assert.equal(config.get('RAILWAY_REFRESH_TOKEN'), 'new-for-test');
        const request = JSON.parse(options.payload);
        if (restrictWorkspace && request.query.includes('workspaceId:$')) {
          body = {errors: [{message: 'Not Authorized'}]};
        } else if (denied && request.query.includes(denied)) {
          body = {errors: [{message: 'sensitive-provider-error-for-test', extensions: {code: forbidden ? 'FORBIDDEN' : 'INTERNAL'}}]};
        } else if (request.query.includes('project(id:')) {
          body = {data: {project: {id: 'p', workspaceId: projectWorkspace}}};
        } else if (request.query.includes('customer{')) {
          body = {data: {project: {id: 'p', workspaceId: projectWorkspace}, workspace: {id: 'w', plan: 'FREE',
            customer: {currentUsage: usage, billingPeriod: {start: '2026-12-01', end: '2027-01-01'},
              subscriptions: [{status: 'active', nextInvoiceCurrentTotal: amount}]}}}};
        } else {
          assert.doesNotMatch(request.query, /startDate|endDate|groupBy/);
          const project = request.query.includes('projectId:$id');
          assert.equal(request.variables.id, project ? 'p' : 'w');
          if (request.query.includes('estimatedUsage')) {
            body = {data: {estimatedUsage: [{measurement: 'NETWORK_TX_GB', estimatedValue: project ? projectedGB : 4}]}};
          } else {
            body = {data: {usage: noMetrics ? [] : [{measurement: 'NETWORK_TX_GB', value: project ? projectGB : 11}]}};
          }
        }
      }
      return {getResponseCode: () => 200, getContentText: () => JSON.stringify(body)};
    }}
  });
  vm.runInContext(source, context);
  return {monitor: () => context.billkuMonitor(), config, requests, logs};
}

test('refresh rotation persists before queries and only project costs for BillKu are included', () => {
  const f = fixture();
  const report = f.monitor();
  assert.match(report, /Rp0, proyek US\$0\.0500, proyeksi proyek US\$0\.10, proyeksi workspace US\$0\.20/);
  assert.equal(JSON.parse(f.config.get('RAILWAY_LAST_REPORT')).summary, report);
  assert.doesNotMatch(JSON.stringify([f.logs, f.requests, report]), /old-for-test|new-for-test|access-for-test/);
});

test('paid invoice and 80 percent usage produce an actionable alert', () => {
  const f = fixture({usage: 4, amount: 1});
  assert.throws(f.monitor, err => err.name === 'BillKuUsageAlert' &&
    err.message.includes('tagihan berikutnya positif') && err.message.includes('80%'));
});

test('projection denial retains actual usage and requests a retry with a sanitized error', () => {
  const f = fixture({usage: 0.5, denied: 'estimatedUsage'});
  assert.throws(f.monitor, err => err.name === 'BillKuCheck' &&
    err.message.includes('0.5000') && !err.message.includes('sensitive-provider-error'));
  assert.equal(JSON.parse(f.config.get('RAILWAY_LAST_REPORT')).incomplete.length, 2);
});

test('rejected workspace or wrong scopes abort before reporting', () => {
  for (const setup of [{projectWorkspace: 'wrong'}, {scope: 'openid workspace:admin offline_access'}]) {
    const f = fixture(setup);
    assert.throws(f.monitor);
    assert.equal(f.config.has('RAILWAY_LAST_REPORT'), false);
    assert.deepEqual(f.logs, []);
  }
});

test('a viewer with restricted billing still records measured workspace and project usage and forecast', () => {
  const f = fixture({denied: 'customer{', forbidden: true});
  assert.doesNotMatch(f.monitor(), /Rp0|Railway FREE|sensitive-provider-error/);
  const r = JSON.parse(f.config.get('RAILWAY_LAST_REPORT'));
  assert.equal(r.workspaceUSD, 0.55);
  assert.equal(r.projectUSD, 0.05);
  assert.equal(r.forecastUSD, 0.2);
  assert.equal(r.projectForecastUSD, 0.1);
  assert.equal(r.period, null);
  assert.match(r.summary, /periode tagihan berjalan/);
  assert.match(r.summary, /tagihan berikutnya belum terverifikasi/);
  assert.match(r.limited.join(' '), /tagihan.*izin baca/);
  assert.deepEqual(r.incomplete, []);
});

test('a project-only Railway viewer gets a healthy check with both project metrics and unknown workspace totals', () => {
  const f = fixture({restrictWorkspace: true});
  const summary = f.monitor();
  const r = JSON.parse(f.config.get('RAILWAY_LAST_REPORT'));
  assert.match(summary, /proyek US\$0\.0500, proyeksi proyek US\$0\.10, proyeksi workspace belum tersedia/);
  assert.doesNotMatch(summary, /Rp0|Railway FREE/);
  assert.equal(r.workspaceUSD, null);
  assert.equal(r.forecastUSD, null);
  assert.equal(r.projectUSD, 0.05);
  assert.equal(r.projectForecastUSD, 0.1);
  assert.equal(r.limited.length, 3);
  assert.deepEqual(r.incomplete, []);
  assert.deepEqual(r.warnings, []);
});

test('project-only actual and forecast trigger both quota warnings and retain restricted workspace status', () => {
  const f = fixture({restrictWorkspace: true, projectGB: 80, projectedGB: 110});
  assert.throws(f.monitor, err => err.name === 'BillKuUsageAlert' &&
    /pemakaian proyek mencapai 80%/.test(err.message) && /proyeksi proyek menghabiskan/.test(err.message));
  assert.equal(JSON.parse(f.config.get('RAILWAY_LAST_REPORT')).workspaceUSD, null);
});

test('if a viewer also loses access to project usage, the check raises an alert', () => {
  const f = fixture({restrictWorkspace: true, forbidden: true, denied: 'usage(projectId:'});
  assert.throws(f.monitor, err => err.name === 'BillKuUsageAlert' && /pemakaian proyek BillKu tidak dapat dipantau/.test(err.message));
});

test('a transient billing failure retries, and missing telemetry never becomes a zero measurement', () => {
  const f = fixture({denied: 'customer{', noMetrics: true});
  assert.throws(f.monitor, err => err.name === 'BillKuCheck' && !/Rp0|US\$0\.0000/.test(err.message));
  const r = JSON.parse(f.config.get('RAILWAY_LAST_REPORT'));
  assert.equal(r.workspaceUSD, null);
  assert.equal(r.projectUSD, null);
  assert.equal(r.forecastUSD, 0.2);
  assert.equal(r.incomplete.length, 3);
});

function oauthFixture() {
  const props = new Map(Object.entries({
    RAILWAY_CLIENT_ID: 'client', RAILWAY_WORKSPACE_ID: 'w', RAILWAY_PROJECT_ID: 'p', RAILWAY_FREE_QUOTA_USD: '5'
  }));
  const user = new Map();
  function store(map) {
    return {getProperty: k => map.get(k), setProperty: (k, v) => map.set(k, v), deleteProperty: k => map.delete(k)};
  }
  const state = {withMethod(name) { assert.equal(name, 'billkuRailwayCallback'); return this; },
    withArgument(k, v) { this[k] = v; return this; }, withTimeout() { return this; }, createToken() { return 'signed-state'; }};
  let challenge;
  const logs = [];
  const context = vm.createContext({
    ScriptApp: {getScriptId: () => 'script-for-test', newStateToken: () => state},
    HtmlService: {createHtmlOutput: s => s},
    PropertiesService: {getScriptProperties: () => store(props), getUserProperties: () => store(user)},
    Utilities: {getUuid: () => crypto.randomUUID(), DigestAlgorithm: {SHA_256: 'sha256'},
      computeDigest: (alg, msg) => crypto.createHash(alg).update(msg).digest(),
      base64EncodeWebSafe: bytes => bytes.toString('base64url')},
    LockService: {getUserLock: () => ({waitLock() {}, releaseLock() {}})}, console: {log: s => logs.push(s)},
    UrlFetchApp: {fetch(url, options) {
      assert.equal(options.followRedirects, false);
      let data;
      if (url.endsWith('/oauth/token')) {
        assert.equal(crypto.createHash('sha256').update(options.payload.code_verifier).digest('base64url'), challenge);
        assert.equal(options.payload.code, 'only-for-test');
        data = {access_token: 'token-for-test', refresh_token: 'refresh-for-test', scope: 'openid workspace:viewer offline_access'};
      } else {
        assert.equal(options.headers.Authorization, 'Bearer token-for-test');
        const query = JSON.parse(options.payload).query;
        assert.match(query, /project\(id:/);
        assert.doesNotMatch(query, /customer/);
        data = {data: {project: {id: 'p', workspaceId: 'w'}, workspace: {id: 'w', plan: 'FREE',
          customer: {currentUsage: 0, billingPeriod: {start: 'start', end: 'end'},
            subscriptions: [{status: 'active', nextInvoiceCurrentTotal: 0}]}}}};
      }
      return {getResponseCode: () => 200, getContentText: () => JSON.stringify(data)};
    }}
  });
  vm.runInContext(source, context);
  context.beginBillKuRailwayAuthorization();
  const auth = new URL(props.get('RAILWAY_CONSENT_URL'));
  assert.equal(auth.hostname, 'backboard.railway.com');
  assert.equal(auth.searchParams.get('scope'), 'openid workspace:viewer offline_access');
  challenge = auth.searchParams.get('code_challenge');
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  return {props, user, state, logs, context};
}

test('PKCE callback binds to the owner request, is single-use, and confirms workspace before replacing the grant', () => {
  const {props, user, state, logs, context} = oauthFixture();
  assert.throws(() => context.billkuRailwayCallback({parameter: {billkuNonce: 'wrong', code: 'only-for-test'}}));
  const e = {parameter: {billkuNonce: state.billkuNonce, code: 'only-for-test'}};
  assert.match(context.billkuRailwayCallback(e), /sudah terhubung/);
  assert.equal(props.get('RAILWAY_REFRESH_TOKEN'), 'refresh-for-test');
  assert.equal(props.has('RAILWAY_CONSENT_URL'), false);
  assert.equal(user.has('rwPending'), false);
  assert.throws(() => context.billkuRailwayCallback(e));
  assert.doesNotMatch(JSON.stringify(logs), /only-for-test|token-for-test|refresh-for-test|signed-state/);
});

test('private editor completes only the original owner callback and erases the temporary URL', () => {
  const {props, user, logs, context} = oauthFixture();
  const base = 'https://script.google.com/macros/d/script-for-test/usercallback';
  const fields = 'code=only-for-test&state=signed-state&iss=https%3A%2F%2Fbackboard.railway.com';
  for (const bad of [
    'https://example.com/?' + fields, base + '/?' + fields, base + '?' + fields + '#x',
    base + '?' + fields.replace('signed-state', 'other'), base + '?' + fields.replace('backboard.railway.com', 'example.com'),
    base + '?' + fields + '&code=other', base + '?' + fields.replace('only-for-test', '%GE'),
    base + '?' + fields + '&unknown', base + '?' + fields + '&redir&redir',
    base + '?' + fields.replace(/&iss=.*/, '')
  ]) {
    props.set('RAILWAY_CALLBACK_RETURN', bad);
    assert.throws(() => context.finishBillKuRailwayAuthorization());
    assert.equal(props.has('RAILWAY_CALLBACK_RETURN'), false);
    assert.equal(props.has('RAILWAY_REFRESH_TOKEN'), false);
  }
  const pending = user.get('rwPending');
  for (const bad of [{...JSON.parse(pending), verifier: 'wrong'}, {...JSON.parse(pending), expires: 1}]) {
    user.set('rwPending', JSON.stringify(bad));
    props.set('RAILWAY_CALLBACK_RETURN', base + '?' + fields);
    assert.throws(() => context.finishBillKuRailwayAuthorization());
    assert.equal(props.has('RAILWAY_CALLBACK_RETURN'), false);
  }
  user.set('rwPending', pending);
  props.set('RAILWAY_CALLBACK_RETURN', base + '?' + fields + '&authuser=2&redir');
  context.finishBillKuRailwayAuthorization();
  assert.equal(props.has('RAILWAY_CALLBACK_RETURN'), false);
  assert.equal(props.has('RAILWAY_CONSENT_URL'), false);
  assert.equal(props.get('RAILWAY_REFRESH_TOKEN'), 'refresh-for-test');
  assert.equal(user.has('rwPending'), false);
  props.set('RAILWAY_CALLBACK_RETURN', base + '?' + fields);
  assert.throws(() => context.finishBillKuRailwayAuthorization());
  assert.equal(props.has('RAILWAY_CALLBACK_RETURN'), false);
  assert.doesNotMatch(JSON.stringify(logs), /only-for-test|token-for-test|refresh-for-test|signed-state/);
});
