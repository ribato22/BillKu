import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

async function fixture(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Customer-links-test", businessName: "Toko Tautan",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), method + " " + path).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("POST", "customers", { name: "Pelanggan Utama", email: "pelanggan-utama@example.test" });
  const other = await api("POST", "customers", { name: "Pelanggan Lain" });
  const alternate = await api("POST", "customers/" + other.id + "/statement-link");
  await api("POST", "customers/" + customer.id + "/statement-link");
  const sale = {
    customerId: customer.id, currencyCode: "IDR", issueDate: "2026-01-01",
    items: [{ description: "Cetak", qty: 1, unitPrice: 250000 }],
  };
  const invoice = await api("POST", "invoices", { ...sale, dueDate: "2026-02-01" });
  await api("PATCH", "invoices/" + invoice.id + "/status", { status: "sent" });
  await api("POST", "invoices/" + invoice.id + "/payments", {
    date: "2026-01-05", amount: 50000, method: "cash", idempotencyKey: randomUUID(),
  });
  const quote = await api("POST", "quotations", { ...sale, validUntil: "2099-01-01" });
  const approval = await api("POST", "quotations/" + quote.id + "/approval-link", { expectedVersion: 0 });
  const path = "customers/" + customer.id + "/links";
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const item = (name: RegExp) => dialog.getByRole("listitem", { name });
  const open = async () => {
    await page.goto("/dashboard/customers");
    const row = page.getByRole("row").filter({ hasText: customer.name });
    const manage = row.getByRole("button", { name: "Kelola tautan" });
    await expect(manage).toBeInViewport({ ratio: 1 });
    await manage.click();
    await expect(dialog.getByRole("heading", { name: "Tautan pelanggan" })).toBeVisible();
  };
  return { api, path, invoice, approval, alternate, dialog, action, item, open };
}

test("a guest can download current PDFs but an already open page cannot download after revocation", async ({ page, browser, baseURL }) => {
  const { api, path, invoice, approval } = await fixture(page, baseURL!);
  const buyer = await browser.newContext({ baseURL, viewport: { width: 360, height: 640 }, serviceWorkers: "block" });
  try {
    await buyer.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const documents = [
      { url: "/i/" + invoice.publicId, pdf: "/api/v1/invoices/public/" + invoice.publicId + "/pdf" },
      { url: "/q/" + approval.publicId, pdf: "/api/v1/quotation-approvals/" + approval.publicId + "/pdf" },
    ];
    for (const { url, pdf } of documents) {
      const tab = await buyer.newPage();
      await tab.goto(url);
      const button = tab.getByRole("button", { name: "Unduh PDF" });
      await tab.route("**" + pdf, route => route.fulfill({ status: 429 }), { times: 1 });
      await button.click();
      await expect(tab.getByText("Gagal mengunduh PDF. Coba lagi.")).toBeVisible();
      const [download, response] = await Promise.all([
        tab.waitForEvent("download"),
        tab.waitForResponse(r => new URL(r.url()).pathname === pdf),
        button.click(),
      ]);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toMatch(/^application\/pdf/);
      expect(response.headers()["cache-control"]).toContain("no-store");
      expect(response.headers()["x-robots-tag"]).toContain("noindex");
      expect(await response.request().headerValue("authorization")).toBeNull();
      expect(await response.request().headerValue("cookie")).toBeNull();
      const content = await response.body();
      expect(content.toString("ascii", 0, 5)).toBe("%PDF-");
      expect(content.includes("InstrumentSerif")).toBe(true);
      expect(download.suggestedFilename()).toMatch(/\.pdf$/);
      expect(await download.failure()).toBeNull();
    }
    const links = await api("GET", path);
    await api("POST", path, { action: "revoke-all", expectedVersion: links.version });
    for (const [index, { pdf }] of documents.entries()) {
      const tab = buyer.pages()[index];
      const button = tab.getByRole("button", { name: "Unduh PDF" });
      const [denied] = await Promise.all([tab.waitForResponse(r => new URL(r.url()).pathname === pdf), button.click()]);
      expect(denied.status()).toBe(404);
      await expect(button).toHaveCount(0);
      await expect(tab.getByRole("alert")).toBeVisible();
    }
  } finally {
    await buyer.close();
  }
});

test("the mobile owner sets a Jakarta expiry, copies a replacement and revokes this customer's links across tabs", async ({ page, context, baseURL }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(baseURL!).origin });
  const { api, path, invoice, alternate, dialog, action, item, open } = await fixture(page, baseURL!);
  await open();
  await expect(dialog.getByText("Aktif", { exact: true })).toHaveCount(4);
  await expect(item(/^Penawaran/)).toContainText("Versi 1");
  const bill = item(/^Faktur/);
  await bill.getByRole("button", { name: "Atur batas" }).click();
  const date = dialog.getByLabel("Batas akses (WIB)");
  await date.fill("2020-01-01T12:00");
  await expect(action("Simpan batas")).toBeDisabled();
  await date.fill("2099-06-03T10:20");
  await action("Simpan batas").click();
  await expect(bill).toContainText(/3 Jun 2099.*10[.:]20 WIB/);
  await bill.getByRole("button", { name: "Ganti tautan" }).click();
  await expect(date).toHaveValue("2099-06-03T10:20");
  await action("Ganti alamat").click();
  const address = dialog.getByLabel("Alamat tautan pelanggan");
  await expect(address).toBeVisible();
  const replacement = new URL(await address.inputValue());
  expect(replacement.pathname).not.toBe("/i/" + invoice.publicId);
  expect(replacement.origin).toBe(new URL(baseURL!).origin);
  await address.locator("..").getByRole("button", { name: "Salin tautan" }).click();
  await expect(dialog.getByRole("status")).toContainText("Tautan tersalin");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(replacement.href);
  const inventory = await api("GET", path);
  expect(inventory.links).toContainEqual(expect.objectContaining({
    kind: "invoice", state: "active", path: replacement.pathname, expiresAt: "2099-06-03T03:20:00.000Z",
  }));
  const publicInvoice = "/api/v1/invoices/public/";
  expect((await page.request.get(publicInvoice + invoice.publicId)).status()).toBe(404);
  const fresh = publicInvoice + replacement.pathname.split("/").pop();
  expect((await (await page.request.get(fresh)).json()).data).toMatchObject({ remaining: 200000 });
  const receipt = item(/^Kuitansi/);
  await receipt.getByRole("button", { name: "Cabut tautan" }).click();
  await action("Cabut akses").click();
  await expect(receipt).toContainText("Dicabut");
  await expect(receipt.getByRole("button", { name: "Salin tautan" })).toHaveCount(0);
  const statement = await context.newPage();
  await statement.goto("/dashboard/customers");
  await statement.getByRole("row").filter({ hasText: "Pelanggan Utama" }).getByRole("button", { name: "Rekap tagihan" }).click();
  await expect(statement.getByRole("button", { name: "Salin tautan", exact: true })).toBeVisible();
  const details = await context.newPage();
  await details.goto("/dashboard/invoices/" + invoice.id);
  const copy = details.getByRole("button", { name: "Salin tautan pelanggan" });
  await expect(copy).toBeVisible();
  await page.bringToFront();
  await action("Cabut semua").click();
  await action("Ya, cabut semua").click();
  await expect(dialog.getByText("Dicabut", { exact: true })).toHaveCount(4);
  await expect(action("Salin tautan")).toHaveCount(0);
  await expect(statement.getByRole("button", { name: "Buat tautan", exact: true })).toBeVisible();
  await expect(copy).toHaveCount(0);
  expect((await page.request.get(fresh)).status()).toBe(404);
  expect((await page.request.get("/api/v1/statements/public/" + alternate.publicId)).ok()).toBe(true);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("expired customer links cannot be copied and stale confirmations reload the latest links", async ({ page, baseURL }) => {
  const { api, path, dialog, action, item, open } = await fixture(page, baseURL!);
  const inventory = await api("GET", path);
  const statement = inventory.links.find((link: { kind: string }) => link.kind === "statement");
  await api("POST", path, {
    action: "expire", expectedVersion: statement.version, expiresAt: new Date(Date.now() + 2500).toISOString(),
  });
  await open();
  const summary = item(/^Rekap/);
  await expect(summary).toContainText("Kedaluwarsa");
  await expect(summary.getByRole("button", { name: "Salin tautan" })).toHaveCount(0);
  await expect(summary.getByRole("button", { name: "Ganti tautan" })).toBeVisible();
  await action("Cabut semua").click();
  const bill = inventory.links.find((link: { kind: string }) => link.kind === "invoice");
  await api("POST", path, { action: "rotate", expectedVersion: bill.version });
  await action("Ya, cabut semua").click();
  await expect(dialog.getByRole("alert")).toContainText("Daftar tautan berubah");
  await expect(item(/^Faktur/)).toContainText("Aktif");
  await expect(item(/^Kuitansi/)).toContainText("Aktif");
  await summary.getByRole("button", { name: "Ganti tautan" }).click();
  await action("Ganti alamat").click();
  await expect(dialog.getByLabel("Alamat tautan pelanggan")).toHaveValue(/\/s\/[\w-]+$/);
  expect((await page.request.get("/api/v1/statements/public/" + statement.path.split("/").pop())).status()).toBe(404);
});

test("checkout access stays separate from the provider and the statement shortcut cannot revoke a newer link", async ({ page, baseURL }) => {
  const { api, path, dialog, action, item, open } = await fixture(page, baseURL!);
  const inventory = await api("GET", path);
  // The checkout page is synthetic to avoid creating a live gateway transaction.
  // The development server may cancel the first read and remount the dialog.
  const inventoryRoute = "**/api/v1/" + path;
  await page.route(inventoryRoute, route => route.request().method() !== "GET" ? route.continue() : route.fulfill({ json: { data: {
    ...inventory, links: [...inventory.links, {
      kind: "checkout", state: "active", label: "INV-CHECKOUT", path: "/pay/demo-order", version: "sample",
      canRotate: false, revokedAt: null, expiresAt: null, cancelled: false, contentVersion: null,
    }],
  } } }));
  await open();
  const checkout = item(/^Pembayaran/);
  await expect(checkout).toContainText("Masa berlaku transaksi di penyedia pembayaran tetap sama");
  await expect(checkout.getByRole("button", { name: "Ganti tautan" })).toHaveCount(0);
  await checkout.getByRole("button", { name: "Cabut tautan" }).click();
  await expect(dialog).toContainText("Masa berlaku transaksi di penyedia pembayaran tetap sama");
  await action("Batal").click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.unroute(inventoryRoute);
  await page.getByRole("row").filter({ hasText: "Pelanggan Utama" }).getByRole("button", { name: "Rekap tagihan" }).click();
  await action("Cabut tautan").click();
  const statement = inventory.links.find((link: { kind: string }) => link.kind === "statement");
  const rotated = await api("POST", path, { action: "rotate", expectedVersion: statement.version });
  const latest = rotated.links.find((link: { kind: string }) => link.kind === "statement");
  await action("Ya, cabut tautan").click();
  await expect(dialog.getByRole("status")).toContainText("Tautan rekap telah berubah");
  await expect(dialog.getByLabel("Tautan rekap")).toHaveValue(new URL(latest.path, baseURL).href);
  expect((await page.request.get("/api/v1/statements/public/" + latest.path.split("/").pop())).ok()).toBe(true);
});
