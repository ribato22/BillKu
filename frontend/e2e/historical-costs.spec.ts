import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

async function shop(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Historical-BillKu-test", businessName: "Kedai Riwayat",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("customers", { name: "Pelanggan Uji" });
  async function issue(items: object[], currencyCode = "IDR") {
    const invoice = await api("invoices", { customerId: customer.id, issueDate: "2026-01-01", dueDate: "2026-01-31",
      currencyCode, items, taxEnabled: false });
    const path = "invoices/" + invoice.id;
    await api(path + "/status", { status: "sent" }, "PATCH");
    return { path, invoice };
  }
  return { issue, api };
}

test("a mobile owner completes historical invoice costs in steps with a partial payment and a lost save", async ({ page, context, baseURL, browser }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { issue, api } = await shop(page);
  const product = await api("products", { name: "Teh", price: 10000, trackStock: true, currentStock: 7 });
  const { invoice, path } = await issue([
    { productId: product.id, description: "Teh", qty: 2, unitPrice: 10000 },
    { description: "Bungkus", qty: 1, unitPrice: 2000 },
  ]);
  await api(path + "/payments", { date: "2026-01-12", amount: 11000, method: "cash" });
  await api("products/" + product.id, { unitCost: 8000, expectedCostVersion: product.costVersion, costRequestId: randomUUID() }, "PATCH");
  const unpaid = await issue([{ description: "Susu", qty: 1, unitPrice: 14000 }]);
  const usd = await issue([{ description: "Kopi", qty: 1, unitPrice: 850 }], "USD");
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByLabel("Tanggal Mulai").fill("2026-01-01");
  await page.getByLabel("Tanggal Akhir").fill("2026-01-31");
  await page.getByRole("button", { name: "Buat Laporan" }).click();
  await expect(page.getByText(/2 baris pada 1 faktur/)).toBeVisible();
  await page.getByRole("button", { name: "Tinjau HPP historis" }).click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const invoiceButton = (number: string) => dialog.getByRole("button").filter({ hasText: number });
  await expect(invoiceButton(invoice.invoiceNumber)).toBeVisible();
  await expect(invoiceButton(unpaid.invoice.invoiceNumber)).toHaveCount(0);
  await dialog.getByLabel("Semua tanggal").check();
  await expect(invoiceButton(unpaid.invoice.invoiceNumber)).toBeVisible();
  await expect(invoiceButton(usd.invoice.invoiceNumber)).toHaveCount(0);
  await dialog.getByLabel("Semua tanggal").uncheck();
  await invoiceButton(invoice.invoiceNumber).click();
  const price = dialog.getByLabel(/Harga pokok per unit.*Teh/);
  await expect(price).toHaveValue("");
  await price.fill("6.000");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await price.fill("6000");
  const review = button("Pratinjau margin");
  await expect(review).toBeDisabled();
  await dialog.getByLabel("Alasan pengisian").fill("Nota rahasia nomor 81");
  await context.setOffline(true);
  await expect(dialog).toContainText("sedang offline");
  await expect(review).toBeDisabled();
  await context.setOffline(false);
  await expect(price).toHaveValue("6000");
  await review.click();
  await expect(dialog.getByRole("status")).toContainText("1 baris");
  await expect(dialog.getByRole("region")).toContainText(/Rp\s?12\.000/);
  await expect(dialog.getByRole("region")).toContainText("45,45%");
  const save = button("Simpan HPP");
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await save.click();
  await expect(page.getByText(/1 baris pada 1 faktur/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Laba kotor sementara" })).toContainText(/Rp\s?5\.000/);
  await page.goto("/dashboard/" + path);
  await page.getByRole("button", { name: "Lengkapi HPP" }).click();
  await expect(dialog).toContainText("Nota rahasia nomor 81");
  await expect(price).toHaveCount(0);
  await dialog.getByLabel(/Harga pokok per unit.*Bungkus/).fill("0");
  await dialog.getByLabel("Alasan pengisian").fill("Kemasan gratis dari pemasok");
  await button("Koreksi HPP").click();
  await expect(dialog.getByLabel(/Harga pokok baru per unit.*Teh/)).toHaveValue("");
  await expect(dialog.getByLabel(/Harga pokok.*Bungkus/)).toHaveCount(0);
  await expect(dialog.getByLabel("Alasan koreksi")).toHaveValue("");
  await button("Lengkapi HPP").click();
  await expect(dialog.getByLabel(/Harga pokok per unit.*Bungkus/)).toHaveValue("0");
  await review.click();
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /benar-benar tanpa biaya/ }).check();
  const endpoint = "**/api/v1/" + path + "/historical-costs";
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(button("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Periksa penyimpanan" }).click();
  const retry = page.waitForRequest(endpoint);
  await button("Periksa penyimpanan").click();
  expect((await retry).postDataJSON()).toEqual(original);
  const margin = page.getByRole("region", { name: "Margin saat faktur terbit" });
  await expect(margin).toContainText("45,45%");
  await margin.getByRole("button", { name: "Riwayat HPP" }).click();
  await expect(dialog.getByRole("article")).toHaveCount(2);
  await expect(dialog.getByText("Kemasan gratis dari pemasok")).toHaveCount(1);
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  expect(await api("products/" + product.id)).toMatchObject({ currentStock: 7, unitCost: 8000 });
  expect(await api(path)).toMatchObject({ total: 22000, remaining: 11000 });
  expect(await api("reports/profit-loss?from=2026-01-01&to=2026-01-31&currencyCode=IDR"))
    .toMatchObject({ revenue: 11000, grossProfit: 5000, costOfGoodsSold: 6000, missingCostCount: 0 });
  const guest = await browser.newPage({ baseURL });
  try {
    expect((await guest.request.get("/api/v1/" + path + "/historical-costs")).status()).toBe(401);
    const publicInvoice = await guest.request.get("/api/v1/invoices/public/" + invoice.publicId);
    expect(publicInvoice.ok()).toBe(true);
    expect(await publicInvoice.text()).not.toMatch(/Nota rahasia|Kemasan gratis|unitCost|lineCost|historicalCost/);
  } finally { await guest.close(); }
});

test("an owner corrects only manual costs once, preserving an installment, stock and the original audit trail", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { issue, api } = await shop(page);
  const product = await api("products", { name: "Kue", price: 5000, unitCost: 4000, trackStock: true, currentStock: 8 });
  const { path } = await issue([
    { productId: product.id, description: "Kue", qty: 1, unitPrice: 5000 },
    { description: "Kopi", qty: 2, unitPrice: 10000 },
  ]);
  await api(path + "/payments", { date: "2026-01-12", amount: 12500, method: "cash" });
  const costs = path + "/historical-costs";
  const detail = await api(costs);
  const { invoiceItemId } = detail.items.find((item: { description: string }) => item.description === "Kopi");
  await api(costs, { requestId: randomUUID(), expectedVersion: detail.version, reason: "Catatan awal",
    items: [{ invoiceItemId, unitCost: 6000 }] });
  const report = "reports/profit-loss?from=2026-01-01&to=2026-01-31&currencyCode=IDR";
  expect(await api(report)).toMatchObject({ costOfGoodsSold: 8000, grossProfit: 4500 });
  await page.goto("/dashboard/" + path);
  const margin = page.getByRole("region", { name: "Margin saat faktur terbit" });
  await expect(margin).toContainText("36%");
  await margin.getByRole("button", { name: "Riwayat HPP" }).click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Koreksi HPP").click();
  const price = dialog.getByLabel(/Harga pokok baru per unit.*Kopi/);
  await expect(dialog.getByLabel(/Harga pokok baru per unit.*Kue/)).toHaveCount(0);
  await expect(dialog).toContainText(/HPP saat ini Rp\s*6\.000/);
  await price.fill("6000");
  await expect(dialog.getByRole("alert")).toContainText("Nilainya sama");
  await price.fill("0");
  const review = button("Pratinjau margin");
  await expect(review).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill("Harga per bungkus salah");
  await review.click();
  const save = button("Simpan koreksi");
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole("checkbox", { name: /benar-benar tanpa biaya/ })).toBeVisible();
  await button("Kembali").click();
  await price.fill("4000");
  await review.click();
  await expect(dialog).toContainText("36%");
  await expect(dialog).toContainText("52%");
  await expect(dialog).toContainText(/Per unit Rp\s*6\.000 → Rp\s*4\.000/);
  await expect(dialog).toContainText("cicilan dan retur");
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const endpoint = "**/api/v1/" + costs;
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(dialog).toContainText("Koreksi HPP manual");
  expect(original).toMatchObject({ correction: true, items: [{ invoiceItemId, unitCost: 4000 }] });
  await page.reload();
  await page.getByRole("button", { name: "Periksa penyimpanan" }).click();
  const retry = page.waitForRequest(endpoint);
  await button("Periksa penyimpanan").click();
  expect((await retry).postDataJSON()).toEqual(original);
  await expect(dialog).toBeHidden();
  await expect(margin).toContainText("52%");
  await margin.getByRole("button", { name: "Riwayat HPP" }).click();
  await expect(dialog.getByRole("article")).toHaveCount(2);
  await expect(dialog.getByRole("article").first()).toContainText("Harga per bungkus salah");
  await expect(dialog.getByRole("article").first()).toContainText(/Total Rp\s*12\.000 → Rp\s*8\.000/);
  await expect(dialog.getByRole("article").last()).toContainText("Catatan awal");
  expect(await api(report)).toMatchObject({ costOfGoodsSold: 6000, grossProfit: 6500 });
  expect(await api(path)).toMatchObject({ total: 25000, remaining: 12500 });
  expect(await api("products/" + product.id)).toMatchObject({ currentStock: 8, unitCost: 4000 });
});

test("USD costs preserve cents and a stale preview cannot overwrite another owner's tab", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const { issue, api } = await shop(page);
  const { path } = await issue([{ description: "Coffee", qty: 2, unitPrice: 850 }], "USD");
  await page.goto("/dashboard/" + path);
  await page.getByRole("button", { name: "Add missing costs" }).click();
  const dialog = page.getByRole("dialog");
  const price = dialog.getByLabel(/Cost per unit.*USD/);
  await price.fill("4.251");
  await expect(dialog.getByRole("alert")).toContainText("2 decimal places");
  await price.fill("4.25");
  await dialog.getByLabel("Reason for entry").fill("Draft amount");
  await dialog.getByRole("button", { name: "Preview margin" }).click();
  await expect(dialog).toContainText("50%");
  const detail = await api(path + "/historical-costs");
  await api(path + "/historical-costs", { requestId: randomUUID(), reason: "Original purchase record",
    expectedVersion: detail.version, items: [{ invoiceItemId: detail.items[0].invoiceItemId, unitCost: 510 }] });
  await dialog.getByRole("button", { name: "Save costs" }).click();
  await expect(dialog.getByRole("alert")).toContainText("invoice changed");
  await dialog.getByRole("button", { name: "Reload invoice" }).click();
  await expect(dialog).toContainText("Original purchase record");
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  expect((await api(path + "/historical-costs")).history).toHaveLength(1);
});
