import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const picker = /pilih produk|choose a product/i;
const addItem = /tambah item|add item/i;
const useNew = /simpan dan gunakan|save and use/i;
const mobile = test.extend({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function register(page: Page) {
  const response = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Studio Mawar", email: `catalog-${randomUUID()}@example.test`, password: "BillKu-browser-test",
  } });
  expect(response.ok()).toBe(true);
  return { Authorization: `Bearer ${(await response.json()).data.accessToken}` };
}

mobile("the customer directory accepts a name alone and can clear a saved email", async ({ page }) => {
  const headers = await register(page);
  const api = "/api/v1/customers";
  await page.goto("/dashboard/customers");
  await page.getByRole("button", { name: /tambah pelanggan|add customer/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("#name").fill("Pelanggan tanpa email");
  const created = page.waitForResponse(r => new URL(r.url()).pathname === api && r.request().method() === "POST");
  await dialog.getByRole("button", { name: /^(tambah|add)$/i }).click();
  expect((await created).status()).toBe(201);
  const row = page.getByRole("row").filter({ hasText: "Pelanggan tanpa email" });
  await expect(row).toBeVisible();
  const list = await page.request.get(api, { headers });
  const [customer] = (await list.json()).data;
  expect(customer).toMatchObject({ name: "Pelanggan tanpa email", email: null });

  const address = "billing@example.test";
  await row.getByRole("button", { name: /^edit$/i }).click();
  await dialog.locator("#email").fill(address);
  await dialog.getByRole("button", { name: /^(simpan|save)$/i }).click();
  await expect(row.getByText(address)).toBeVisible();

  await row.getByRole("button", { name: /^edit$/i }).click();
  await dialog.locator("#email").fill("");
  await dialog.getByRole("button", { name: /^(simpan|save)$/i }).click();
  await expect(dialog).toHaveCount(0);
  const saved = await page.request.get(api + "/" + customer.id, { headers });
  expect((await saved.json()).data.email).toBeNull();
});

mobile("a first invoice can create its customer and service without losing the draft", async ({ page }) => {
  const headers = await register(page);
  await page.goto("/dashboard/invoices");
  await page.locator('a[href="/dashboard/invoices/new"]').first().click();
  await page.locator("textarea").fill("Termin pertama");
  await page.locator("#dueDate").fill("2030-06-30");
  await page.locator("#customer").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/belum ada pelanggan|no customers yet/i)).toBeVisible();
  await dialog.getByRole("button", { name: /tambah pelanggan|add customer/i }).click();
  await dialog.getByLabel(/^(nama|name)$/i).fill("Toko Karya");
  await dialog.getByLabel(/email/i).fill("toko@example.test");
  await dialog.getByRole("button", { name: useNew }).click();
  await expect(page.locator("#customer")).toHaveText("Toko Karya");
  await page.getByRole("button", { name: addItem }).click();
  const row = page.getByRole("row").last();
  await row.getByRole("spinbutton").fill("2");
  await row.getByRole("button", { name: picker }).click();
  await expect(dialog.getByText(/belum ada produk|no products yet/i)).toBeVisible();
  await dialog.getByRole("button", { name: /tambah produk atau jasa|add product or service/i }).click();
  await dialog.getByLabel(/^(nama|name)$/i).fill("Jasa desain");
  await dialog.getByLabel(/harga|price/i).fill("12500");
  await dialog.getByLabel(/satuan|unit/i).fill("jam");
  await dialog.getByRole("button", { name: useNew }).click();
  await expect(row.getByRole("button", { name: "Jasa desain" })).toBeVisible();
  await expect(row.getByRole("spinbutton")).toHaveValue("2");
  await expect(page.locator("textarea")).toHaveValue("Termin pertama");
  await expect(page.locator("#dueDate")).toHaveValue("2030-06-30");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const [created] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/v1/invoices"),
    page.getByRole("button", { name: /simpan draf|save draft/i }).tap(),
  ]);
  expect(created.status()).toBe(201);
  const { data: draft } = await created.json();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + draft.id);
  const invoices = await page.request.get("/api/v1/invoices", { headers });
  const records = (await invoices.json()).data;
  expect(records).toEqual([expect.objectContaining({ total: 25000, notes: "Termin pertama" })]);

  await page.goto(`/dashboard/invoices/${records[0].id}/edit`);
  await expect(page.getByRole("button", { name: "Jasa desain" })).toBeVisible();
  await page.locator("textarea").fill("Catatan diperbarui");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByRole("button", { name: /simpan perubahan|save changes/i }).tap();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + draft.id);
  const edited = await page.request.get(`/api/v1/invoices/${records[0].id}`, { headers });
  expect((await edited.json()).data).toMatchObject({ total: 25000, notes: "Catatan diperbarui" });
});

test("invoice search reaches customers and products outside the first page and keeps the first line", async ({ page }) => {
  // A self-hosted HTTP origin on the LAN exposes getRandomValues but not randomUUID.
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, "randomUUID", { value: undefined });
  });
  const headers = await register(page);
  for (let i = 1; i <= 21; i++) {
    const suffix = String(i).padStart(2, "0");
    const customer = await page.request.post("/api/v1/customers", { headers, data: { name: `Pembeli ${suffix}` } });
    const product = await page.request.post("/api/v1/products", { headers, data: { name: `Jasa ${suffix}`, price: i * 100 } });
    expect(customer.ok() && product.ok()).toBe(true);
  }
  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Pembeli 01" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Pembeli 21" })).toHaveCount(0);
  await dialog.getByRole("searchbox").fill("Pembeli 21");
  await dialog.getByRole("button", { name: "Pembeli 21" }).click();
  await page.getByRole("button", { name: addItem }).click();
  await page.getByRole("button", { name: picker }).click();
  await dialog.getByRole("button", { name: /Jasa 01/ }).click();
  await page.getByRole("button", { name: addItem }).click();
  await page.getByRole("button", { name: picker }).click();
  await expect(dialog.getByRole("button", { name: /Jasa 01/ })).toBeDisabled();
  await dialog.getByRole("searchbox").fill("Jasa 21");
  await dialog.getByRole("button", { name: /Jasa 21/ }).click();
  await expect(page.getByRole("button", { name: "Jasa 01" })).toBeVisible();
  const created = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/invoices"));
  await page.getByRole("button", { name: /simpan draf|save draft/i }).click();
  const { data: draft } = await (await created).json();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + draft.id);
  const response = await page.request.get("/api/v1/invoices", { headers });
  const [invoice] = (await response.json()).data;
  expect(invoice.id).toBe(draft.id);
  expect(invoice).toMatchObject({ customer: { name: "Pembeli 21" }, total: 2200 });
  await page.goto(`/dashboard/invoices/${invoice.id}/edit`);
  await expect(page.locator("#customer")).toHaveText("Pembeli 21");
  await expect(page.getByRole("button", { name: "Jasa 21" })).toBeVisible();
  await page.getByRole("button", { name: addItem }).click();
  await expect(page.getByRole("button", { name: picker })).toBeVisible();
});
