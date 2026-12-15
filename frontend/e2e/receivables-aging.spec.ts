import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

type Invoice = { id: string; publicId: string; invoiceNumber: string };
const groupName = /terlambat lebih dari 30 hari/i;
const backToGroup = /kembali ke kelompok piutang/i;

async function createLedger(page: Page) {
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-aging-test", businessName: "Usaha Anyaman",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: {
    name: "Toko Lestari", phone: "081200000000",
  } });
  expect(customer.ok()).toBe(true);
  const customerId = (await customer.json()).data.id;
  // Due dates are calendar days in Jakarta, including before midnight UTC.
  const today = new Date(Date.now() + 7 * 3_600_000);
  function daysAgo(days: number) {
    const date = new Date(today);
    date.setUTCDate(date.getUTCDate() - days);
    return date.toISOString().slice(0, 10);
  }

  async function invoice(unitPrice: number, overdueDays: number, currencyCode = "IDR", draft = false) {
    const created = await page.request.post("/api/v1/invoices", { headers, data: {
      customerId, currencyCode, issueDate: daysAgo(120), dueDate: daysAgo(overdueDays),
      items: [{ description: "Paket anyaman", qty: 1, unitPrice }],
    } });
    expect(created.ok()).toBe(true);
    const record: Invoice = (await created.json()).data;
    if (!draft) {
      const sent = await page.request.patch("/api/v1/invoices/" + record.id + "/status", { headers, data: { status: "sent" } });
      expect(sent.ok()).toBe(true);
    }
    return record;
  }
  return { invoice, headers, today: daysAgo(0) };
}

test("dashboard and receivables actions keep rupiah and dollar invoices separate", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const ledger = await createLedger(page);
  const rupiah = await ledger.invoice(55000, 7);
  const dollar = await ledger.invoice(12500, 7, "USD");
  const picker = page.getByLabel(/mata uang/i);
  const invoiceLink = (invoice: Invoice) => page.getByRole("link", { name: new RegExp(invoice.invoiceNumber) });

  await page.goto("/dashboard");
  await expect(picker).toHaveValue("IDR");
  await expect(invoiceLink(rupiah)).toContainText(/Rp\s*55\.000/);
  await expect(invoiceLink(dollar)).toHaveCount(0);
  await picker.selectOption("USD");
  await expect(invoiceLink(dollar)).toContainText(/US\$\s*125,00/);
  await expect(invoiceLink(rupiah)).toHaveCount(0);

  await page.goto("/dashboard/receivables?currencyCode=USD");
  await page.getByRole("link", { name: "Invoice Belum Lunas" }).click();
  await expect(picker).toHaveValue("USD");
  await expect(invoiceLink(dollar)).toBeVisible();
  await expect(invoiceLink(rupiah)).toHaveCount(0);
  await page.goBack();
  await page.getByRole("link", { name: /catat pembayaran/i }).click();
  await page.locator("#invoice").click();
  await expect(page.getByRole("option", { name: new RegExp(dollar.invoiceNumber) })).toBeVisible();
  await expect(page.getByRole("option", { name: new RegExp(rupiah.invoiceNumber) })).toHaveCount(0);

  const updated = await page.request.patch("/api/v1/business", { headers: ledger.headers, data: { defaultCurrencyCode: "USD" } });
  expect(updated.ok()).toBe(true);
  await page.goto("/dashboard");
  await expect(picker).toHaveValue("USD");
  await expect(invoiceLink(dollar)).toContainText(/US\$\s*125,00/);
  await expect(invoiceLink(rupiah)).toHaveCount(0);
});

test("mobile USD reports preserve historical invoice precision through reminders and payment entry", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const ledger = await createLedger(page);
  const legacy = await ledger.invoice(700, 40, "USD");
  const recent = await ledger.invoice(250, 40, "USD");
  // Only this page sees the pre-migration document. Catalog, reports and other users stay untouched.
  const payments = "/api/v1/invoices/" + legacy.id + "/payments";
  await page.route(url => ["/api/v1/invoices", "/api/v1/reports/recent-invoices"].includes(url.pathname), async route => {
    const response = await route.fetch();
    const json = await response.json();
    const row = json.data.find((invoice: Invoice) => invoice.id === legacy.id);
    if (row) Object.assign(row, { currencyMinorUnit: 0, total: 7, remaining: 7 });
    await route.fulfill({ response, json });
  });
  await page.route("**/api/v1/reports/chart-data?**", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.currencyMinorUnit = 3;
    json.data.topDebtors[0].total = "9500";
    await route.fulfill({ response, json });
  });
  await page.route("**/api/v1/receivables/aging?**", async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const group of json.data.groups) {
      for (const invoice of group.invoices) if (invoice.id === legacy.id) invoice.invoiceCurrencyMinorUnit = 0;
    }
    await route.fulfill({ response, json });
  });
  await page.route("**/api/v1/whatsapp/invoices/" + legacy.id + "/reminder-preview", route =>
    route.fulfill({ json: { data: { remaining: 7, message: "Tagihan " + legacy.invoiceNumber } } }));
  await page.route("**" + payments + "/summary", route => route.fulfill({ json: { data: { remaining: 7 } } }));
  // Capture the write but never post historical units to the real two-digit test ledger.
  await page.route("**" + payments, route => route.fulfill({ status: 409, json: { message: "Saldo berubah" } }));

  await page.goto("/dashboard?currencyCode=USD");
  await expect(page.locator("dl").filter({ hasText: "Piutang belum lunas" })).toContainText(/US\$\s*9,50/);
  await expect(page.getByRole("link", { name: new RegExp(legacy.invoiceNumber) })).toContainText(/US\$\s*7/);
  await expect(page.getByRole("listitem").filter({ hasText: "Toko Lestari" }).filter({ hasText: /9,500/ })).toHaveCount(1);
  await page.getByRole("link", { name: /faktur melewati jatuh tempo/i }).click();
  const legacyRow = page.getByRole("row").filter({ hasText: legacy.invoiceNumber });
  await expect(page.locator("dl > div").filter({ hasText: "Semua faktur" })).toContainText(/US\$\s*9,50/);
  await expect(legacyRow).toContainText(/US\$\s*7/);
  await expect(page.getByRole("row").filter({ hasText: recent.invoiceNumber })).toContainText(/US\$\s*2,50/);
  await legacyRow.getByRole("link", { name: /catat pembayaran/i }).click();
  await expect(page.locator("#amount")).toHaveValue("7");

  await page.goto("/dashboard/receivables?currencyCode=USD&aging=days31_plus");
  const item = page.getByRole("region", { name: groupName }).getByRole("listitem").filter({ hasText: legacy.invoiceNumber });
  await expect(item).toContainText(/US\$\s*7,00/);
  await item.getByRole("button", { name: /pratinjau pengingat/i }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(/US\$\s*7/);
  await dialog.getByRole("button", { name: /^(close|tutup)$/i }).first().click();
  await item.getByRole("link", { name: /catat cicilan/i }).click();
  await expect(page.locator("#amount")).toHaveValue("7");
  await expect(page.locator("#amount")).toHaveAttribute("step", "1");
  const write = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(payments));
  await page.getByRole("button", { name: /simpan pembayaran/i }).click();
  expect((await write).postDataJSON().amount).toBe(7);
});

test("on mobile an owner previews an overdue reminder, recovers one installment and returns to the correct aging group", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(120_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const viewport = { width: 390, height: 844 };
  await page.setViewportSize(viewport);
  const ledger = await createLedger(page);
  const first = await ledger.invoice(400000, 31);
  const second = await ledger.invoice(450000, 64);
  const third = await ledger.invoice(200000, 95);
  const recent = await ledger.invoice(75000, 30);
  const draft = await ledger.invoice(555000, 44, "IDR", true);
  const foreign = await ledger.invoice(12345, 48, "USD");
  const earlier = await page.request.post("/api/v1/invoices/" + second.id + "/payments", { headers: ledger.headers,
    data: { date: ledger.today, amount: 150000, method: "transfer" },
  });
  expect(earlier.ok()).toBe(true);

  await page.goto("/dashboard/receivables");
  const toggle = page.getByRole("button", { name: groupName });
  const panel = page.getByRole("region", { name: groupName });
  const item = (inv: Invoice) => panel.getByRole("listitem").filter({ hasText: inv.invoiceNumber });
  const picker = page.getByLabel(/mata uang/i);
  const back = page.getByRole("link", { name: backToGroup });
  const amount = page.locator("#amount");
  const save = page.getByRole("button", { name: /simpan pembayaran/i });
  const groupUrl = (url: URL, currency: string) => url.pathname === "/dashboard/receivables" &&
    url.searchParams.get("aging") === "days31_plus" && url.searchParams.get("currencyCode") === currency;

  await expect(toggle).toContainText(/Rp\s*900\.000/);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  for (const inv of [first, second, third]) await expect(item(inv)).toBeVisible();
  for (const inv of [recent, draft, foreign]) await expect(item(inv)).toHaveCount(0);
  await expect(item(first)).toContainText("Toko Lestari");
  await expect(item(second)).toContainText(/Rp\s*300\.000/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);

  const attemptedSends: string[] = [];
  await context.route("**/whatsapp/invoices/*/remind", async route => {
    attemptedSends.push("server");
    await route.abort();
  });
  await context.route(/^https:\/\/(?:wa\.me|(?:[a-z]+\.)?whatsapp\.com)\//, async route => {
    attemptedSends.push("WhatsApp");
    await route.abort();
  });
  await item(first).getByRole("button", { name: /pratinjau pengingat/i }).click();
  const preview = page.getByRole("dialog");
  await expect(preview).toContainText(first.invoiceNumber);
  await expect(preview).toContainText(/Rp\s*400\.000/);
  await preview.getByRole("button", { name: /^(close|tutup)$/i }).first().click();
  await expect(preview).not.toBeVisible();
  expect(attemptedSends).toEqual([]);
  const reminders = await page.request.get("/api/v1/whatsapp/invoices/" + first.id + "/reminder-logs", { headers: ledger.headers });
  expect(reminders.ok()).toBe(true);
  expect((await reminders.json()).data).toEqual([]);

  await item(first).getByRole("link", { name: /catat cicilan/i }).click();
  await expect(amount).toHaveValue("400000");
  await amount.fill("200000");
  const paymentPath = "/api/v1/invoices/" + first.id + "/payments";
  // Simulate a lost response after the server commits this installment.
  const requests: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === paymentPath || path.startsWith(paymentPath + "/attempts/")) requests.push(request.method() + " " + path);
  });
  let key = "";
  let receipt = "";
  await page.route("**" + paymentPath, async route => {
    expect(route.request().method()).toBe("POST");
    key = route.request().postDataJSON().idempotencyKey;
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    receipt = (await committed.json()).data.receiptPublicId;
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(page.getByRole("heading", { name: /pembayaran tercatat/i })).toBeVisible();
  expect(key).toBeTruthy();
  expect(receipt).toBeTruthy();
  await expect(page.getByRole("link", { name: /buka kuitansi/i })).toHaveAttribute("href", "/r/" + receipt);
  expect(requests).toEqual(["POST " + paymentPath, "GET " + paymentPath + "/attempts/" + key]);
  await back.click();
  await expect(page).toHaveURL(url => groupUrl(url, "IDR"));
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toContainText(/Rp\s*700\.000/);
  await expect(item(first)).toContainText(/Rp\s*200\.000/);
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  const payments = await page.request.get(paymentPath, { headers: ledger.headers });
  expect(payments.ok()).toBe(true);
  expect((await payments.json()).data).toEqual([expect.objectContaining({ amount: 200000 })]);

  const guest = await browser.newContext({ baseURL, viewport, serviceWorkers: "block" });
  try {
    await guest.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const document = await guest.newPage();
    await document.goto("/i/" + first.publicId);
    await expect(document.getByRole("heading", { name: first.invoiceNumber, exact: true })).toBeVisible();
    const due = document.locator("dt").filter({ hasText: /^Sisa tagihan$/ }).locator("..").locator("dd");
    await expect(due).toHaveText(/^Rp\s*200\.000$/);
    await expect(document.getByRole("link", { name: /buka kuitansi/i })).toHaveCount(1);
  } finally {
    await guest.close();
  }

  await picker.selectOption("USD");
  await expect(toggle).toContainText(/123,45/);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("listitem")).toHaveCount(1);
  await item(foreign).getByRole("link", { name: /catat cicilan/i }).click();
  await expect(amount).toHaveValue("123.45");
  await save.click();
  await back.click();
  await expect(page).toHaveURL(url => groupUrl(url, "USD"));
  await expect(picker).toHaveValue("USD");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("status")).toContainText(/tidak ada faktur terbuka di kelompok ini/i);
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await expect(toggle).toContainText(/0,00/);
});

test("an English link to an aging group recovers from an outage with the exact rupiah balance", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const ledger = await createLedger(page);
  const large = await ledger.invoice(Number.MAX_SAFE_INTEGER, 40);
  const small = await ledger.invoice(2, 50);

  const details = (url: URL) => url.pathname === "/api/v1/receivables/aging" &&
    url.searchParams.get("details") === "true" && url.searchParams.get("currencyCode") === "IDR";
  await page.route(details, route => route.fulfill({ status: 503, json: { message: "Service unavailable" } }));
  const path = "/dashboard/receivables?aging=days31_plus&currencyCode=IDR";
  await page.goto(path);
  const alert = page.getByRole("alert").filter({ hasText: /failed to load receivable data/i });
  await expect(alert).toBeVisible();
  const group = /over 30 days overdue/i;
  const toggle = page.getByRole("button", { name: group });
  const panel = page.getByRole("region", { name: group });
  await expect(toggle).toHaveCount(0);
  await expect(page.getByText("No open invoices in this group.")).toHaveCount(0);

  await page.unroute(details);
  await alert.getByRole("button", { name: /try again/i }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle.getByText(/^IDR\s*9,007,199,254,740,993$/)).toBeVisible();
  await expect(panel.getByRole("listitem")).toHaveCount(2);
  await expect(panel.getByRole("listitem").filter({ hasText: large.invoiceNumber }).getByText(/^IDR\s*9,007,199,254,740,991$/)).toBeVisible();
  await expect(panel.getByRole("listitem").filter({ hasText: small.invoiceNumber }).getByText(/^IDR\s*2$/)).toBeVisible();
  await expect(page).toHaveURL(path);

  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.reload();
  const localized = page.getByRole("button", { name: groupName });
  await expect(localized).toHaveAttribute("aria-expanded", "true");
  await expect(localized.getByText(/^Rp\s*9\.007\.199\.254\.740\.993$/)).toBeVisible();
});
