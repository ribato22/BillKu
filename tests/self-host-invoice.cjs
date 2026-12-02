// Run inside a disposable BillKu API container. No operator credentials are needed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const [action, publicId] = process.argv.slice(2);
const origin = action === 'restored' ? 'http://127.0.0.1:4000' : 'http://frontend:4001';

async function request(path, method = 'GET', body, token) {
  const response = await fetch(origin + '/api/v1/' + path, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status);
  return (await response.json()).data;
}

async function main() {
  if (action === 'seed') {
    const db = new DatabaseSync('/app/data/billku.db', { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM businesses').get().n, 0, 'Use an empty test installation'); }
    finally { db.close(); }
    const date = new Date().toISOString().slice(0, 10);
    const account = await request('auth/register', 'POST', {
      businessName: 'Uji Instalasi', email: randomUUID() + '@example.test', password: randomUUID(),
    });
    const customer = await request('customers', 'POST', { name: 'Pelanggan Uji' }, account.accessToken);
    const invoice = await request('invoices', 'POST', {
      customerId: customer.id, issueDate: date, dueDate: date,
      items: [{ description: 'Jasa uji', qty: 1, unitPrice: 25000 }],
    }, account.accessToken);
    await request('invoices/' + invoice.id + '/payments', 'POST', {
      amount: 10000, method: 'cash', date,
    }, account.accessToken);
    assert.ok(invoice.publicId);
    console.log(invoice.publicId);
    return;
  }
  assert.ok(['verify', 'restored'].includes(action) && publicId, 'Use seed, verify PUBLIC_ID, or restored PUBLIC_ID');
  const invoice = await request('invoices/public/' + encodeURIComponent(publicId));
  assert.equal(invoice.customer.name, 'Pelanggan Uji');
  assert.equal(invoice.total, 25000);
  assert.equal(invoice.totalPaid, 10000);
  assert.equal(invoice.remaining, 15000);
  assert.equal(invoice.receipts.length, 1);
  assert.equal(invoice.receipts[0].amount, 10000);

  if (action === 'verify') {
    const { default: puppeteer } = await import('puppeteer');
    const browser = await puppeteer.launch({
      executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      await page.goto(origin + '/i/' + encodeURIComponent(publicId));
      await page.waitForFunction(number => document.querySelector('h1')?.textContent === number, {}, invoice.invoiceNumber);
      await page.waitForFunction(() => /15[.,]000/.test(document.body.innerText));
      const receiptSelector = 'a[href^="/r/"]';
      await page.waitForSelector(receiptSelector);
      assert.equal(await page.$eval(receiptSelector, link => link.getAttribute('href')), '/r/' + invoice.receipts[0].publicId);
      await Promise.all([page.waitForFunction(() => location.pathname.startsWith('/r/')), page.click(receiptSelector)]);
      await page.waitForFunction(() => /10[.,]000/.test(document.body.innerText));
    } finally { await browser.close(); }
  }
  console.log(action + ': invoice 25000, payment 10000, remaining 15000, one receipt');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
