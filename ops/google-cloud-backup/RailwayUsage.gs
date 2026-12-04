// Private, owner-operated Apps Script. Register the callback as a native PKCE client.
const RW_SCOPE = 'openid workspace:viewer offline_access';
const RW_AUTH = 'https://backboard.railway.com/oauth';
const RW_GRAPHQL = 'https://backboard.railway.com/graphql/v2';

function rwRedirectUri_() {
  return 'https://script.google.com/macros/d/' + ScriptApp.getScriptId() + '/usercallback';
}

function showBillKuRailwayRedirectUri() {
  const uri = rwRedirectUri_();
  console.log(uri);
  return uri;
}

function rwProperty_(key) {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value || !value.trim()) throw new Error('Properti ' + key + ' belum diisi.');
  return value.trim();
}

function rwUserLock_(fn) {
  // The callback and the trigger belong to the same owner. The backup scheduler
  // separately uses ScriptLock, so a refresh cannot deadlock the backup job.
  const lock = LockService.getUserLock();
  lock.waitLock(15000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function rwChallenge_(verifier) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, verifier)
  ).replace(/=+$/, '');
}

function beginBillKuRailwayAuthorization() {
  const client = rwProperty_('RAILWAY_CLIENT_ID');
  rwProperty_('RAILWAY_WORKSPACE_ID');
  rwProperty_('RAILWAY_PROJECT_ID');
  rwFreeQuota_();
  rwUserLock_(function () {
    const verifier = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    const nonce = Utilities.getUuid();
    const state = ScriptApp.newStateToken().withMethod('billkuRailwayCallback')
      .withArgument('billkuNonce', nonce).withTimeout(600).createToken();
    PropertiesService.getUserProperties().setProperty('rwPending', JSON.stringify({
      nonce: nonce, verifier: verifier, expires: Date.now() + 600000
    }));
    const params = {
      client_id: client, response_type: 'code', redirect_uri: rwRedirectUri_(),
      scope: RW_SCOPE, prompt: 'consent', state: state,
      code_challenge: rwChallenge_(verifier), code_challenge_method: 'S256'
    };
    const query = Object.keys(params).map(key => key + '=' + encodeURIComponent(params[key])).join('&');
    PropertiesService.getScriptProperties().setProperty('RAILWAY_CONSENT_URL', RW_AUTH + '/auth?' + query);
  });
  console.log('Buka RAILWAY_CONSENT_URL pada Script Properties dalam 10 menit. Pilih workspace BillKu.');
}

function rwJson_(url, options, label) {
  let response;
  try {
    response = UrlFetchApp.fetch(url, Object.assign({}, options, {
      muteHttpExceptions: true, followRedirects: false
    }));
  } catch (_) {
    throw new Error('Koneksi ke Railway gagal pada ' + label + '.');
  }
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) throw new Error('Railway ' + label + ' HTTP ' + status + '.');
  try { return JSON.parse(response.getContentText()); }
  catch (_) { throw new Error('Railway ' + label + ' mengembalikan respons tidak valid.'); }
}

function rwExchange_(payload) {
  const data = rwJson_(RW_AUTH + '/token', {
    method: 'post', payload: Object.assign({client_id: rwProperty_('RAILWAY_CLIENT_ID')}, payload)
  }, 'OAuth');
  if (!data.access_token || !data.refresh_token) throw new Error('Railway belum memberikan sesi baca berkelanjutan.');
  if (data.scope) {
    const granted = data.scope.trim().split(/\s+/).sort().join(' ');
    if (granted !== RW_SCOPE.split(' ').sort().join(' ')) throw new Error('Cakupan izin Railway tidak sesuai.');
  }
  return data;
}

function rwPending_() {
  const value = PropertiesService.getUserProperties().getProperty('rwPending');
  const pending = value && JSON.parse(value);
  if (!pending || !pending.verifier || !pending.nonce || !Number.isFinite(pending.expires) ||
      pending.expires <= Date.now()) {
    throw new Error('Permintaan izin kedaluwarsa. Jalankan beginBillKuRailwayAuthorization lagi.');
  }
  return pending;
}

// Both entry points hold the user lock and validate the pending owner request.
function rwComplete_(args, pending) {
  if (args.billkuNonce !== pending.nonce) throw new Error('Permintaan izin Railway tidak cocok.');
  PropertiesService.getUserProperties().deleteProperty('rwPending');
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('RAILWAY_CONSENT_URL');
  if (args.error || !args.code) throw new Error('Izin baca Railway belum diberikan.');
  const data = rwExchange_({grant_type: 'authorization_code', code: args.code,
    code_verifier: pending.verifier, redirect_uri: rwRedirectUri_()});
  // Validate the selected resources before replacing an existing credential.
  rwProject_(data.access_token);
  props.setProperty('RAILWAY_REFRESH_TOKEN', data.refresh_token);
}

function billkuRailwayCallback(event) {
  rwUserLock_(() => rwComplete_(event && event.parameter || {}, rwPending_()));
  return HtmlService.createHtmlOutput('Akses pemantauan Railway BillKu sudah terhubung.');
}

function rwUrlFields_(url, expectedBase) {
  if (!url || !url.startsWith(expectedBase + '?') || /[#\s]/.test(url)) {
    throw new Error('Alamat OAuth tidak sesuai dengan endpoint yang terdaftar.');
  }
  const fields = Object.create(null);
  try {
    const decode = text => decodeURIComponent(text.replace(/\+/g, ' '));
    for (let entry of url.slice(expectedBase.length + 1).split('&')) {
      if (entry === 'redir' && expectedBase === rwRedirectUri_()) entry = 'redir=';
      const separator = entry.indexOf('=');
      if (separator < 1) throw new Error();
      const key = decode(entry.slice(0, separator));
      if (Object.prototype.hasOwnProperty.call(fields, key)) throw new Error();
      fields[key] = decode(entry.slice(separator + 1));
    }
  } catch (_) { throw new Error('Parameter OAuth tidak valid.'); }
  return fields;
}

// Private editor recovery for Google multi-login. Accept only the registered
// callback and the same owner-bound PKCE transaction. No bearer is logged.
function finishBillKuRailwayAuthorization() {
  rwUserLock_(function () {
    const props = PropertiesService.getScriptProperties();
    const returned = props.getProperty('RAILWAY_CALLBACK_RETURN');
    props.deleteProperty('RAILWAY_CALLBACK_RETURN');
    const pending = rwPending_();
    const redirect = rwRedirectUri_();
    const args = rwUrlFields_(returned, redirect);
    const requested = rwUrlFields_(props.getProperty('RAILWAY_CONSENT_URL'), RW_AUTH + '/auth');
    if (!args.code || args.error || args.iss !== 'https://backboard.railway.com' ||
        !args.state || args.state !== requested.state || requested.redirect_uri !== redirect ||
        requested.client_id !== rwProperty_('RAILWAY_CLIENT_ID') || requested.scope !== RW_SCOPE ||
        requested.code_challenge_method !== 'S256' || requested.code_challenge !== rwChallenge_(pending.verifier)) {
      throw new Error('Respons OAuth tidak cocok dengan permintaan aktif pemilik.');
    }
    rwComplete_({code: args.code, billkuNonce: pending.nonce}, pending);
  });
  console.log('Akses pemantauan Railway BillKu sudah terhubung.');
}

function rwAccess_() {
  return rwUserLock_(function () {
    const data = rwExchange_({grant_type: 'refresh_token', refresh_token: rwProperty_('RAILWAY_REFRESH_TOKEN')});
    // Persist each rotated token before issuing any API calls.
    PropertiesService.getScriptProperties().setProperty('RAILWAY_REFRESH_TOKEN', data.refresh_token);
    return data.access_token;
  });
}

function rwQuery_(token, query, variables, label) {
  const data = rwJson_(RW_GRAPHQL, {
    method: 'post', contentType: 'application/json', headers: {Authorization: 'Bearer ' + token},
    payload: JSON.stringify({query: query, variables: variables})
  }, label);
  if (!data.data || data.errors && data.errors.length) {
    // Provider messages may contain personal data. Classify them without logging them.
    const errors = data.errors || [];
    const denied = errors.length && errors.every(e => e && (
      /^(FORBIDDEN|UNAUTHORIZED|PERMISSION_DENIED)$/i.test(e.extensions && e.extensions.code || '') ||
      /\b(forbidden|unauthori[sz]ed|not authori[sz]ed|access denied|insufficient permissions?)\b/i.test(e.message || '')));
    const error = new Error(label + (denied ? ' dibatasi izin baca Railway.' : ' belum tersedia dari Railway.'));
    if (denied) error.name = 'RailwayReadDenied';
    throw error;
  }
  return data.data;
}

function rwFreeQuota_() {
  // The recurring grant displayed in Plans differs from temporary account credits.
  const quota = Number(rwProperty_('RAILWAY_FREE_QUOTA_USD'));
  if (!Number.isFinite(quota) || quota <= 0) throw new Error('Kuota bulanan Free harus positif.');
  return quota;
}

function rwProject_(token) {
  const id = rwProperty_('RAILWAY_PROJECT_ID');
  const workspace = rwProperty_('RAILWAY_WORKSPACE_ID');
  const data = rwQuery_(token, 'query($p:String!){project(id:$p){id workspaceId}}', {p: id}, 'identitas proyek');
  if (!data.project || data.project.id !== id || data.project.workspaceId !== workspace) {
    throw new Error('Proyek dan workspace BillKu tidak cocok.');
  }
}

function rwBilling_(token) {
  const workspace = rwProperty_('RAILWAY_WORKSPACE_ID');
  const data = rwQuery_(token,
    'query($w:String!){workspace(workspaceId:$w){id plan ' +
    'customer{currentUsage billingPeriod{start end} subscriptions{status nextInvoiceCurrentTotal}}}}',
    {w: workspace}, 'data tagihan');
  if (!data.workspace || data.workspace.id !== workspace) throw new Error('Workspace BillKu tidak cocok.');
  const c = data.workspace.customer;
  if (!data.workspace.plan || !c || typeof c.currentUsage !== 'number' || !Number.isFinite(c.currentUsage) ||
      c.currentUsage < 0 || !c.billingPeriod || !c.billingPeriod.start || !c.billingPeriod.end ||
      !Array.isArray(c.subscriptions)) throw new Error('Pemakaian atau periode tagihan belum tersedia.');
  const active = c.subscriptions.filter(s => s && s.status !== 'canceled');
  if (!active.length || active.some(s => !s.status || !Number.isFinite(s.nextInvoiceCurrentTotal))) {
    throw new Error('Nominal tagihan Railway belum dapat diverifikasi.');
  }
  return {
    plan: data.workspace.plan, usageUSD: c.currentUsage, period: c.billingPeriod,
    paidInvoiceExpected: active.some(s => s.nextInvoiceCurrentTotal > 0),
    subscriptionActive: active.every(s => s.status === 'active')
  };
}

// Same resource units and USD conversion rates as the official railway usage CLI.
const RW_RATES = {MEMORY_USAGE_GB: 10 / 43200, CPU_USAGE: 20 / 43200, NETWORK_TX_GB: 0.05,
  DISK_USAGE_GB: 0.15 / 43200, BACKUP_USAGE_GB: 0.15 / 43200};

function rwCost_(rows, field) {
  let total = 0;
  for (const item of rows) {
    if (!item || !Object.prototype.hasOwnProperty.call(RW_RATES, item.measurement) ||
        !Number.isFinite(item[field]) || item[field] < 0) throw new Error('Data metrik Railway tidak valid.');
    total += RW_RATES[item.measurement] * item[field];
  }
  return total;
}

function rwMetric_(token, project, forecast) {
  // With no dates Railway returns the current billing period. A viewer can have
  // project-level access even when every workspace-level billing query is denied.
  const scope = project ? 'projectId' : 'workspaceId';
  const id = rwProperty_(project ? 'RAILWAY_PROJECT_ID' : 'RAILWAY_WORKSPACE_ID');
  const metric = forecast ? 'estimatedUsage' : 'usage';
  const field = forecast ? 'estimatedValue' : 'value';
  const label = (forecast ? 'proyeksi' : 'pemakaian') + (project ? ' proyek' : ' workspace');
  const query = 'query($id:String!,$m:[MetricMeasurement!]!){' + metric + '(' + scope +
    ':$id,measurements:$m){measurement ' + field + '}}';
  const rows = rwQuery_(token, query, {id: id, m: Object.keys(RW_RATES)}, label)[metric];
  if (!Array.isArray(rows) || !rows.length) throw new Error(label + ' belum tersedia.');
  return rwCost_(rows, field);
}

function billkuMonitor() {
  const token = rwAccess_();
  rwProject_(token);
  const quota = rwFreeQuota_();
  const incomplete = [];
  const limited = [];
  const warnings = [];
  function read(label, fn, required) {
    try { return fn(); } catch (err) {
      if (err.name === 'RailwayReadDenied') {
        limited.push(label + ' dibatasi izin baca');
        if (required) warnings.push(label + ' BillKu tidak dapat dipantau');
      }
      else incomplete.push(label + ' belum terverifikasi');
      return null;
    }
  }
  const billing = read('tagihan', () => rwBilling_(token));
  const now = new Date();
  const projectUsage = read('pemakaian proyek', () => rwMetric_(token, true, false), true);
  const projectForecast = read('proyeksi proyek', () => rwMetric_(token, true, true), true);
  const usage = billing ? billing.usageUSD : read('pemakaian workspace', () => rwMetric_(token, false, false));
  const forecast = read('proyeksi workspace', () => rwMetric_(token, false, true));
  if (billing && (billing.plan !== 'FREE' || !billing.subscriptionActive)) warnings.push('paket Free tidak aktif');
  if (billing && billing.paidInvoiceExpected) warnings.push('tagihan berikutnya positif');
  if (usage !== null && usage >= quota * 0.8) warnings.push('pemakaian workspace mencapai 80% kuota acuan');
  else if (projectUsage !== null && projectUsage >= quota * 0.8) warnings.push('pemakaian proyek mencapai 80% kuota acuan');
  if (forecast !== null && forecast >= quota) warnings.push('proyeksi workspace menghabiskan kuota acuan');
  else if (projectForecast !== null && projectForecast >= quota) warnings.push('proyeksi proyek menghabiskan kuota acuan');
  const usd = (n, digits) => n === null ? 'belum tersedia' : 'US$' + n.toFixed(digits);
  const summary = 'Railway ' + (billing ? billing.plan : '(paket belum terverifikasi)') +
    ', pemakaian workspace ' + usd(usage, 4) + ' untuk periode tagihan berjalan' +
    ', kuota acuan US$' + quota.toFixed(2) + ', tagihan berikutnya ' +
    (billing ? (billing.paidInvoiceExpected ? 'positif' : 'Rp0') : 'belum terverifikasi') + ', proyek ' +
    usd(projectUsage, 4) + ', proyeksi proyek ' + usd(projectForecast, 2) +
    ', proyeksi workspace ' + usd(forecast, 2) + '.';
  const report = {checkedAt: now.toISOString(), period: billing ? billing.period : null,
    workspaceUSD: usage, projectUSD: projectUsage, forecastUSD: forecast, projectForecastUSD: projectForecast,
    summary: summary, warnings: warnings, incomplete: incomplete, limited: limited};
  PropertiesService.getScriptProperties().setProperty('RAILWAY_LAST_REPORT', JSON.stringify(report));
  if (warnings.length || incomplete.length) {
    const err = new Error(summary + ' ' + warnings.concat(limited, incomplete).join(', ') + '.');
    // Temporary failures retry hourly. Expected workspace restrictions are recorded quietly.
    err.name = incomplete.length ? 'BillKuCheck' : 'BillKuUsageAlert';
    throw err;
  }
  console.log(summary);
  return summary;
}
