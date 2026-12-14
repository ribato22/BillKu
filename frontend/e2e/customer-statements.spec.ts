import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function ownerApi(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-statement-test", businessName: "Usaha Rekap",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  const send = async (method: string, path: string, data?: object) => {
    const response = await page.request.fetch("/api/v1" + path, { method, headers, data });
    expect(response.ok(), method + " " + path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  };
  async function invoice(customerId: string, price: number, currencyCode = "IDR", issue = true) {
    const record = await send("POST", "/invoices", {
      customerId, currencyCode, issueDate: "2026-12-01", dueDate: "2026-12-15",
      items: [{ description: "Jasa uji", qty: 1, unitPrice: price }],
    });
    if (issue) await send("PATCH", "/invoices/" + record.id + "/status", { status: "sent" });
    return record as { id: string; publicId: string; invoiceNumber: string };
  }
  const pay = (id: string, amount: number) => send("POST", "/invoices/" + id + "/payments", {
    date: "2026-12-02", method: "cash", amount, idempotencyKey: randomUUID(),
  });
  return { send, invoice, pay };
}

const create = /buat tautan|create link/i;
const manage = /rekap tagihan|billing statement/i;
const refresh = /perbarui rekap|refresh statement/i;
const empty = /tidak ada tagihan terbuka|no open invoices/i;
const unavailable = /rekap tidak tersedia|statement unavailable/i;

test("mobile overpayment receipt keeps the original split and the statement keeps credit apart from open balances", async ({ page, browser, baseURL }) => {
  const { send, invoice, pay } = await ownerApi(page);
  const customer = await send("POST", "/customers", { name: "Pelanggan bersaldo" });
  const source = await invoice(customer.id, 1000000);
  const other = await invoice(customer.id, 500000);
  await pay(source.id, 250000);
  const payment = await send("POST", "/invoices/" + source.id + "/payments", {
    date: "2026-12-02", method: "transfer", amount: 1150000, idempotencyKey: randomUUID(),
    saveExcess: true, expectedRemaining: 750000,
  });
  const statement = await send("POST", "/customers/" + customer.id + "/statement-link");
  const session = await browser.newContext({ baseURL, viewport: { width: 360, height: 740 }, serviceWorkers: "block" });
  try {
    await session.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const guest = await session.newPage();
    await guest.goto("/r/" + payment.receiptPublicId);
    await expect(guest.getByText(/1\.150\.000/)).toBeVisible();
    await expect(guest.locator("dl > div", { hasText: "Untuk faktur ini" })).toContainText(/750\.000/);
    await expect(guest.locator("dl > div", { hasText: "Masuk ke saldo" })).toContainText(/400\.000/);
    await expect(guest.locator("body")).not.toContainText("Saldo tersedia");
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await guest.goto("/s/" + statement.publicId);
    const idr = guest.getByRole("region", { name: "IDR", exact: true });
    await expect(idr.locator("header")).toContainText(/500\.000/);
    await expect(idr.locator("dl", { hasText: "Saldo tersedia" })).toContainText(/400\.000/);
    await expect(idr).toContainText("tidak otomatis mengurangi tagihan");
    await expect(idr.getByRole("link", { name: source.invoiceNumber })).toHaveCount(0);
    await expect(idr.getByRole("link", { name: other.invoiceNumber })).toBeVisible();
    await pay(other.id, 500000);
    await guest.getByRole("button", { name: refresh }).click();
    await expect(idr.getByRole("listitem")).toHaveCount(0);
    await expect(idr).toContainText(/400\.000/);
    await expect(guest.getByText(empty)).toHaveCount(0);
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  } finally { await session.close(); }
});

test("a mobile statement excludes pending Midtrans invoices until posting restores the actual balance", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const token = "ab".repeat(16);
  let posted = false;
  const fields = { publicId: null, issueDate: "2026-12-01", dueDate: "2026-12-15", totalCredited: 0 };
  await page.route("**/api/v1/statements/public/" + token, route => route.fulfill({ json: { data: {
    businessName: "Usaha Rekap", customerName: "Pelanggan Rekap",
    groups: [{ currencyCode: "IDR", currencyMinorUnit: 0, remaining: posted ? 125000 : 25000, invoices: [
      { ...fields, invoiceNumber: "INV-GATEWAY", total: 300000, totalPaid: posted ? 200000 : 0,
        remaining: posted ? 100000 : 300000, pendingPosting: !posted },
      { ...fields, invoiceNumber: "INV-OPEN", total: 25000, totalPaid: 0, remaining: 25000 },
    ] }],
  } } }));
  await page.goto("/s/" + token);
  const idr = page.getByRole("region", { name: "IDR", exact: true });
  const pending = idr.getByRole("listitem").filter({ hasText: "INV-GATEWAY" });
  await expect(pending.getByRole("status")).toContainText(/menunggu pembukuan|awaiting posting/i);
  await expect(pending).toContainText(/jangan bayar lagi|do not pay again/i);
  await expect(pending).not.toContainText(/300[.,]000/);
  await expect(idr.locator("header")).toContainText(/25[.,]000/);
  posted = true;
  await page.getByRole("button", { name: refresh }).click();
  await expect(idr.locator("header")).toContainText(/125[.,]000/);
  await expect(pending).toContainText(/100[.,]000/);
  await expect(pending.getByRole("status")).toHaveCount(0);
});

async function manageStatement(seller: Page, name: string) {
  await seller.goto("/dashboard/customers");
  await seller.getByRole("textbox").fill(name);
  await seller.getByRole("row").filter({ hasText: name }).getByRole("button", { name: manage }).click();
  return seller.getByRole("dialog");
}

test("a guest statement separates open balances by currency and refreshes after settlement", async ({ page: seller, browser, baseURL }) => {
  const { send, invoice, pay } = await ownerApi(seller);
  for (let n = 0; n < 20; n++) {
    await send("POST", "/customers", { name: "A" + String(n).padStart(2, "0") });
  }
  const name = "Z - Pelanggan Rekap";
  const customer = await send("POST", "/customers", { name });
  const other = await send("POST", "/customers", { name: "Pelanggan Lain" });
  const first = await invoice(customer.id, 1000000);
  const next = await invoice(customer.id, 250000);
  const usd = await invoice(customer.id, 12035, "USD");
  const draft = await invoice(customer.id, 777000, "IDR", false);
  const paid = await invoice(customer.id, 55000);
  const unrelated = await invoice(other.id, 99000);
  await pay(first.id, 400000);
  await pay(usd.id, 2005);
  await pay(paid.id, 55000);
  const credit = await send("POST", "/credit-notes", {
    customerId: customer.id, invoiceId: first.id, issueDate: "2026-12-02",
    reason: "Retur uji", items: [{ description: "Retur", qty: 1, unitPrice: 100000 }],
  });
  await send("POST", "/credit-notes/" + credit.id + "/apply/" + first.id);
  const dialog = await manageStatement(seller, name);
  await dialog.getByRole("button", { name: create }).click();
  const open = dialog.getByRole("link", { name: /buka rekap|open statement/i });
  await expect(open).toBeVisible();
  const target = new URL((await open.getAttribute("href"))!, baseURL);
  expect(target.origin).toBe(new URL(baseURL!).origin);
  expect(target.pathname).toMatch(/^\/s\/[\w-]+$/);
  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    const guest = await mobile.newPage();
    const response = await guest.goto(target.href);
    expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
    await expect(guest.getByRole("heading", { name: manage })).toBeVisible();
    await expect(guest.getByText(name, { exact: true })).toBeVisible();
    const idr = guest.getByRole("region", { name: "IDR", exact: true });
    const dollars = guest.getByRole("region", { name: "USD", exact: true });
    await expect(idr.getByText(/750[.,]000/)).toBeVisible();
    await expect(dollars).toContainText(/100[.,]30/);
    await expect(idr.getByRole("link", { name: first.invoiceNumber })).toHaveAttribute("href", "/i/" + first.publicId);
    await expect(idr.getByRole("link", { name: next.invoiceNumber })).toBeVisible();
    await expect(dollars.getByRole("link", { name: usd.invoiceNumber })).toBeVisible();
    for (const omitted of [draft, paid, unrelated]) {
      await expect(guest.getByRole("link", { name: omitted.invoiceNumber, exact: true })).toHaveCount(0);
    }
    await idr.getByRole("link", { name: first.invoiceNumber, exact: true }).click();
    await expect(guest.getByRole("heading", { name: first.invoiceNumber, exact: true })).toBeVisible();
    await guest.goto(target.href);
    await expect(idr).toBeVisible();
    await pay(first.id, 500000);
    await pay(next.id, 250000);
    await guest.getByRole("button", { name: refresh }).click();
    await expect(idr).toHaveCount(0);
    await expect(dollars).toContainText(/100[.,]30/);
    await pay(usd.id, 10030);
    await guest.getByRole("button", { name: refresh }).click();
    await expect(guest.getByText(empty)).toBeVisible();
    await expect(dollars).toHaveCount(0);
  } finally { await mobile.close(); }
});

test("an owner can revoke one customer's statement and issue a new link", async ({ page: owner, browser, baseURL }) => {
  const { send, invoice } = await ownerApi(owner);
  const name = "Pelanggan Berbagi";
  const customer = await send("POST", "/customers", { name });
  const issued = await invoice(customer.id, 45000);
  const endpoint = "/customers/" + customer.id + "/statement-link";
  expect(await send("GET", endpoint)).toMatchObject({ publicId: null });
  const dialog = await manageStatement(owner, name);
  await expect(dialog.getByRole("button", { name: create })).toBeVisible();
  expect(await send("GET", endpoint)).toMatchObject({ publicId: null });
  await dialog.getByRole("button", { name: create }).click();
  const open = dialog.getByRole("link", { name: /buka rekap|open statement/i });
  await expect(open).toBeVisible();
  const old = new URL((await open.getAttribute("href"))!, baseURL);
  const repeat = await send("POST", endpoint);
  expect(old.pathname).toBe("/s/" + repeat.publicId);
  await dialog.getByRole("button", { name: /^(cabut tautan|revoke link)$/i }).click();
  await owner.getByRole("button", { name: /ya, cabut tautan|yes, revoke link/i }).click();
  await expect(dialog.getByRole("button", { name: create })).toBeVisible();
  expect(await send("GET", endpoint)).toMatchObject({ publicId: null });
  const session = await browser.newContext({ baseURL, serviceWorkers: "block" });
  try {
    const guest = await session.newPage();
    await guest.goto(old.href);
    await expect(guest.getByRole("heading", { name: unavailable })).toBeVisible();
    await dialog.getByRole("button", { name: create }).click();
    await expect(open).toBeVisible();
    const fresh = new URL((await open.getAttribute("href"))!, baseURL);
    expect(fresh.pathname).not.toBe(old.pathname);
    await guest.goto(fresh.href);
    await expect(guest.getByRole("link", { name: issued.invoiceNumber })).toBeVisible();
    await guest.goto(old.href);
    await expect(guest.getByRole("heading", { name: unavailable })).toBeVisible();
  } finally { await session.close(); }
});
