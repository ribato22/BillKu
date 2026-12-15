import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });

async function shop(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-pricing-test", businessName: "Studio Desain",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const customer = await api("POST", "customers", { name: "Toko Harapan" });
  await api("PATCH", "business", { defaultTaxEnabled: true, defaultTaxRateBps: 1100 });
  return { api, customer };
}

test("a mobile quotation keeps its discounted total from preview through approval and conversion", async ({ page, baseURL }) => {
  const { api, customer } = await shop(page, baseURL!);
  await page.goto("/dashboard/quotations");
  await page.getByRole("button", { name: "Buat Penawaran" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").first().click();
  await page.getByRole("option", { name: customer.name }).click();
  await dialog.getByPlaceholder("Deskripsi", { exact: true }).fill("Konsultasi");
  await dialog.getByPlaceholder("Harga Satuan").fill("100000");
  await expect(dialog.locator("#invoice-tax-rate")).toHaveValue("11");
  await dialog.getByRole("textbox", { name: "Diskon", exact: true }).fill("10");
  await expect(dialog).toContainText(/Rp\s*9\.900/);
  await expect(dialog.getByText(/total penawaran/i).locator("..")).toContainText(/Rp\s*99\.900/);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await dialog.getByRole("button", { name: "Buat Penawaran" }).click();
  const row = page.getByRole("row").filter({ hasText: customer.name });
  await expect(row).toContainText(/Rp\s*99\.900/);
  await api("PATCH", "business", { defaultTaxRateBps: 900 });
  await page.reload();
  await row.getByRole("button", { name: /Tindakan untuk/ }).click();
  await page.getByRole("menuitem", { name: "Edit penawaran" }).click();
  await expect(dialog.locator("#invoice-tax-rate")).toHaveValue("11");
  await expect(dialog.getByRole("textbox", { name: "Diskon", exact: true })).toHaveValue("10");
  await page.keyboard.press("Escape");
  const [quote] = await api("GET", "quotations");
  const link = await api("POST", "quotations/" + quote.id + "/approval-link", { expectedVersion: 0 });
  await page.goto("/q/" + link.publicId);
  await expect(page.getByRole("article")).toContainText(/Diskon.*Rp\s*10\.000/);
  await expect(page.getByRole("article")).toContainText(/PPN.*Rp\s*9\.900/);
  await page.getByRole("button", { name: "Setujui penawaran" }).click();
  await expect(page.getByText(/Setujui penawaran senilai Rp\s*99\.900/)).toBeVisible();
  await page.getByRole("button", { name: "Konfirmasi keputusan" }).click();
  await expect(page.getByText("Penawaran disetujui.", { exact: true })).toBeVisible();
  const invoice = await api("POST", "quotations/" + quote.id + "/convert", {});
  expect(invoice).toMatchObject({ subtotal: 100000, discountAmount: 10000, taxAmount: 9900, total: 99900 });
});

test("a recurring schedule keeps a fixed discount and its own tax rate after the business defaults change", async ({ page, baseURL }) => {
  const { api, customer } = await shop(page, baseURL!);
  await page.goto("/dashboard/recurring");
  await page.getByRole("button", { name: "Buat Baru" }).click();
  await page.getByRole("combobox").filter({ has: page.getByRole("option", { name: customer.name }) }).selectOption(customer.id);
  await page.locator('input[type=date]').fill("2099-01-01");
  await page.getByPlaceholder("Deskripsi...").fill("Langganan");
  await page.getByPlaceholder("Harga", { exact: true }).fill("100000");
  const rate = page.locator("#invoice-tax-rate");
  await expect(rate).toHaveValue("11");
  await page.getByRole("combobox", { name: "Jenis diskon" }).selectOption("amount");
  await page.getByRole("textbox", { name: "Diskon", exact: true }).fill("20000");
  await expect(page.getByText(/Rp\s*88\.800/)).toBeVisible();
  await rate.fill("7,5");
  await expect(page.getByText(/Rp\s*86\.000/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(361);
  await page.getByRole("button", { name: "Simpan", exact: true }).click();
  await expect(page.getByText(/per invoice/i)).toContainText(/Rp\s*86\.000/);
  await api("PATCH", "business", { defaultTaxRateBps: 500 });
  await page.reload();
  await expect(page.getByText(/per invoice/i)).toContainText(/Rp\s*86\.000/);
  await page.getByRole("button", { name: "Generate" }).click();
  await expect(page.getByText("Invoice berhasil digenerate!")).toBeVisible();
  expect(await api("GET", "invoices")).toMatchObject([
    { subtotal: 100000, discountAmount: 20000, taxAmount: 6000, total: 86000 },
  ]);
});

for (const currencyChange of [true, false]) {
  test("an open schedule keeps its original amounts when " + (currencyChange ? "currency" : "tax") + " changes on reconnect", async ({ page, baseURL }) => {
    const { api, customer } = await shop(page, baseURL!);
    await page.goto("/dashboard/recurring");
    const create = page.getByRole("button", { name: "Buat Baru" });
    const save = page.getByRole("button", { name: "Simpan", exact: true });
    await create.click();
    await page.getByLabel("Pelanggan", { exact: true }).selectOption(customer.id);
    await page.locator("input[type=date]").fill("2099-02-01");
    await page.getByPlaceholder("Deskripsi...").fill("Berlangganan");
    const price = page.getByPlaceholder("Harga", { exact: true });
    const discount = page.getByRole("textbox", { name: "Diskon", exact: true });
    const rate = page.locator("#invoice-tax-rate");
    await price.fill("100000");
    await page.getByRole("combobox", { name: "Jenis diskon" }).selectOption("amount");
    await discount.fill("20000");
    await expect(page.getByText(/Rp\s*88\.800/)).toBeVisible();
    await expect(save).toBeEnabled();
    await api("PATCH", "business", currencyChange ? { defaultCurrencyCode: "USD" } : { defaultTaxRateBps: 700 });
    const check = page.waitForResponse(r => r.url().endsWith("/api/v1/business") && r.request().method() === "GET");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect((await check).ok()).toBe(true);
    await expect(page.getByRole("alert").filter({ hasText: /pengaturan usaha berubah/i })).toBeVisible();
    await expect(price).toHaveValue("100000");
    await expect(discount).toHaveValue("20000");
    await expect(rate).toHaveValue("11");
    await expect(page.getByText(/Rp\s*88\.800/)).toBeVisible();
    await expect(save).toBeDisabled();
    expect(await api("GET", "recurring-invoices")).toEqual([]);
    await page.getByRole("button", { name: "Batal", exact: true }).click();
    await create.click();
    await expect(rate).toHaveValue(currencyChange ? "11" : "7");
    await expect(price).toHaveValue("0");
    await expect(discount).toHaveValue("");
    await expect(page.locator("#invoice-discount-type")).toContainText(currencyChange ? "USD" : "IDR");
  });
}
