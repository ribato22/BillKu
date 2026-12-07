import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const viewport = { width: 390, height: 844 };
test.use({ viewport, isMobile: true, hasTouch: true });
const settingsPath = "/dashboard/settings/tax";
const saveSettings = /simpan pengaturan pajak/i;
const businessName = "Studio Pajak Kain";
const customerName = "Toko Kain Uji";
const productName = "Pewarna kain";
const password = "BillKu-tax-mobile-test";

async function register(request: APIRequestContext) {
  const email = randomUUID() + "@example.test";
  const registered = await request.post("/api/v1/auth/register", { data: { email, password, businessName } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const res = await request.fetch("/api/v1" + path, { method, headers, data });
    expect(res.ok(), method + " " + path).toBe(true);
    return (await res.json()).data;
  }
  return { email, api };
}

async function saveTax(page: Page) {
  const [result] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/v1/business" && r.request().method() === "PATCH"),
    page.getByRole("button", { name: saveSettings }).click(),
  ]);
  return result;
}

async function createDraft(page: Page, expectedRate: RegExp, expectedTotal: RegExp) {
  await page.goto("/dashboard/invoices/new");
  await expect(page.getByRole("textbox", { name: /tarif ppn faktur/i })).toHaveValue(expectedRate);
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: customerName, exact: true }).click();
  await page.getByRole("button", { name: /^tambah item$/i }).click();
  await page.getByRole("row").last().getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(productName) }).click();
  const total = page.getByText("Total", { exact: true }).last().locator("..");
  await expect(total).toContainText(expectedTotal);
  const [created] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/v1/invoices" && r.request().method() === "POST"),
    page.getByRole("button", { name: /simpan draf/i }).click(),
  ]);
  expect(created.status()).toBe(201);
  const { data } = await created.json();
  expect(data.id).toEqual(expect.any(String));
  await expect(page).toHaveURL(url => url.pathname === `/dashboard/invoices/${data.id}`);
  return data.id as string;
}

test("a mobile owner retains fractional VAT after signing in again and changing the default keeps issued amounts", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const shop = await register(page.request);
  const customer = await shop.api("POST", "/customers", { name: customerName });
  await shop.api("POST", "/products", { name: productName, price: 80000 });
  const older = await shop.api("POST", "/invoices", {
    customerId: customer.id, taxEnabled: true, taxRateBps: 1000, issueDate: "2026-01-10", dueDate: "2026-02-10",
    items: [{ description: productName, unitPrice: 80000, qty: 1 }],
  });
  await shop.api("PATCH", "/invoices/" + older.id + "/status", { status: "sent" });

  await page.goto(settingsPath);
  const enabled = page.getByRole("switch", { name: /aktifkan ppn/i });
  await expect(enabled).not.toBeChecked();
  await enabled.click();
  const rate = page.getByRole("textbox", { name: /tarif ppn/i });
  await rate.fill("8,03");
  await page.getByRole("textbox", { name: /NPWP/i }).fill("12.345.678.9-012.345");
  const saved = await saveTax(page);
  expect(saved.ok()).toBe(true);
  await expect(page.getByRole("status").filter({ hasText: /pengaturan pajak disimpan/i })).toBeVisible();
  expect((await saved.json()).data).toMatchObject({ defaultTaxEnabled: true, defaultTaxRateBps: 803, taxId: "123456789012345" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);

  await page.getByRole("button", { name: /buka atau tutup menu/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(businessName) }).click();
  await page.getByRole("menuitem", { name: /keluar/i }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.locator("#email").fill(shop.email);
  await page.locator("#password").fill(password);
  await page.locator("button[type=submit]").click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto(settingsPath);
  await expect(enabled).toBeChecked();
  await expect(rate).toHaveValue(/^8[.,]03$/);
  await expect(page.getByRole("textbox", { name: /NPWP/i })).toHaveValue("123456789012345");

  const withTax = await createDraft(page, /^8[.,]03$/, /Rp\s*86\.424/);
  const taxed = await shop.api("GET", "/invoices/" + withTax);
  expect(taxed).toMatchObject({ subtotal: 80000, taxEnabled: true, taxRateBps: 803, taxAmount: 6424, total: 86424 });
  await page.goto(settingsPath);
  await enabled.click();
  expect((await saveTax(page)).ok()).toBe(true);
  await page.reload();
  await expect(enabled).not.toBeChecked();
  const withoutTax = await createDraft(page, /^0(?:[.,]00?)?$/, /Rp\s*80\.000/);
  expect(await shop.api("GET", "/invoices/" + withoutTax)).toMatchObject({ taxEnabled: false, taxAmount: 0, total: 80000 });
  await page.goto("/dashboard/invoices/" + withTax + "/edit");
  await expect(page.getByRole("textbox", { name: /tarif ppn faktur/i })).toHaveValue(/^8[.,]03$/);

  await page.goto("/dashboard/invoices/" + older.id);
  await expect(page.getByRole("heading", { name: older.invoiceNumber })).toBeVisible();
  await expect(page.getByText(/^PPN\s*\(10%\)$/).locator("..")).toContainText(/Rp\s*8\.000/);
  const publicSession = await browser.newContext({ baseURL, viewport, serviceWorkers: "block" });
  try {
    await publicSession.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const guest = await publicSession.newPage();
    await guest.goto("/i/" + older.publicId);
    await expect(guest.getByRole("heading", { name: older.invoiceNumber })).toBeVisible();
    const amount = (label: string) => guest.locator("dt").filter({ hasText: new RegExp("^" + label + "$") }).locator("../dd");
    await expect(amount("Pajak")).toHaveText(/^Rp\s*8\.000$/);
    await expect(amount("Sisa tagihan")).toHaveText(/^Rp\s*88\.000$/);
  } finally { await publicSession.close(); }
});

test("a failed tax save leaves the stored business settings intact and can be retried", async ({ page, context, request, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const shop = await register(page.request);
  const otherShop = await register(request);
  await page.goto(settingsPath);
  await page.getByRole("switch", { name: /aktifkan ppn/i }).click();
  const rate = page.getByRole("textbox", { name: /tarif ppn/i });
  await rate.fill("5,25");
  const endpoint = "**/api/v1/business";
  await page.route(endpoint, route => route.request().method() === "PATCH"
    ? route.fulfill({ status: 503, json: { message: "Service unavailable" } }) : route.continue());
  expect((await saveTax(page)).status()).toBe(503);
  await expect(page.getByRole("alert").filter({ hasText: /hasil penyimpanan belum dapat dipastikan/i })).toBeVisible();
  await expect(rate).toHaveValue(/^5[.,]25$/);
  expect(await shop.api("GET", "/business")).toMatchObject({defaultTaxEnabled: false, defaultTaxRateBps: 1100});
  await page.unroute(endpoint);
  expect((await saveTax(page)).ok()).toBe(true);
  expect(await shop.api("GET", "/business")).toMatchObject({ defaultTaxEnabled: true, defaultTaxRateBps: 525 });
  expect(await otherShop.api("GET", "/business")).toMatchObject({ defaultTaxEnabled: false, defaultTaxRateBps: 1100 });
});

test("an owner can recover the saved tax settings after the acknowledgement is lost", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const shop = await register(page.request);
  await page.goto(settingsPath);
  const enabled = page.getByRole("switch", { name: "Enable VAT" });
  const rate = page.getByRole("textbox", { name: "VAT rate (%)" });
  const save = page.getByRole("button", { name: "Save tax settings" });
  await enabled.click();
  await rate.fill("3.99");
  let commits = 0;
  await page.route("**/api/v1/business", async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    commits++;
    await response.dispose();
    await route.abort("connectionreset");
  });
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: /save result is unconfirmed/i })).toBeVisible();
  await expect(rate).toBeDisabled();
  expect(await shop.api("GET", "/business")).toMatchObject({ defaultTaxEnabled: true, defaultTaxRateBps: 399 });
  await page.getByRole("button", { name: "Check saved settings" }).click();
  await expect(rate).toHaveValue("3.99");
  await expect(rate).toBeEnabled();
  await expect(enabled).toBeChecked();
  await expect(save).toBeDisabled();
  expect(commits).toBe(1);
});

test("a queued USD draft retains its currency and tax after the business changes both defaults", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const shop = await register(page.request);
  const original = await shop.api("PATCH", "/business", { defaultCurrencyCode: "USD", defaultTaxEnabled: true, defaultTaxRateBps: 725 });
  const customer = await shop.api("POST", "/customers", { name: "Earlier customer" });
  await page.goto("/dashboard/invoices/new");
  await expect(page.getByRole("textbox", { name: "Invoice VAT rate (%)" })).toHaveValue("7.25");
  await context.setOffline(true);
  await page.evaluate(async ({ businessId, customerId }) => {
    // Replay the v1.8 queue shape, which stored the invoice rate as a percentage.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("BillKuDB:" + businessId);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("syncQueue", "readwrite");
        tx.objectStore("syncQueue").add({
          entityId: crypto.randomUUID(), entityType: "invoice", operation: "create", attempts: 0, createdAt: new Date(),
          data: { customerId, issueDate: "2026-06-01", dueDate: "2026-06-30",
            currencyCode: "USD", currencyMinorUnit: 2, subtotal: 10001, taxRate: 7.25, tax: 725, total: 10726,
            items: [{ productName: "Historic service", quantity: 1, unitPrice: 10001, total: 10001 }],
          },
        });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, { businessId: original.id, customerId: customer.id });
  await shop.api("PATCH", "/business", { defaultCurrencyCode: "IDR", defaultTaxEnabled: true, defaultTaxRateBps: 399 });
  await context.setOffline(false);
  await page.reload();
  await expect.poll(async () => (await shop.api("GET", "/invoices")).length).toBe(1);
  const [invoice] = await shop.api("GET", "/invoices");
  expect(invoice).toMatchObject({ currencyCode: "USD", currencyMinorUnit: 2, subtotal: 10001,
    taxEnabled: true, taxRateBps: 725, taxAmount: 725, total: 10726 });
  await page.goto("/dashboard/invoices/" + invoice.id);
  await expect(page.getByText(/PPN\s*\(7\.25%\)/).locator("..")).toContainText("7,25");
});
