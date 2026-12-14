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
  await api("products/" + product.id, { unitCost: 8000 }, "PATCH");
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
