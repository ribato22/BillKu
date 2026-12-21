import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

test("mobile profit uses issued costs per installment, isolates provisional USD and clears stale results", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Profit-BillKu-test", businessName: "Kedai Laba",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function save(path: string, data: object, method = "POST") {
    const response = await page.request.fetch("/api/v1/" + path, { headers, data, method });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await save("customers", { name: "Pelanggan Kedai" });
  const product = await save("products", { name: "Teh", price: 100000, unitCost: 60000, trackStock: true, currentStock: 8 });
  const common = { customerId: customer.id, issueDate: "2026-01-01", dueDate: "2026-02-28" };
  const invoice = await save("invoices", { ...common, taxEnabled: true, taxRateBps: 1000,
    items: [{ productId: product.id, description: "Teh", qty: 1, unitPrice: 100000 }] });
  const idr = "invoices/" + invoice.id;
  await save(idr + "/status", { status: "sent" }, "PATCH");
  await save("products/" + product.id, { unitCost: 90000, expectedCostVersion: product.costVersion, costRequestId: randomUUID() }, "PATCH");
  await save(idr + "/payments", { date: "2026-01-10", amount: 44000, method: "cash" });
  await save(idr + "/payments", { date: "2026-02-10", amount: 66000, method: "cash" });
  const usdInvoice = await save("invoices", { ...common, currencyCode: "USD", taxEnabled: false,
    items: [{ description: "Tanpa harga pokok", qty: 1, unitPrice: 1234 }] });
  const usd = "invoices/" + usdInvoice.id;
  await save(usd + "/status", { status: "sent" }, "PATCH");
  await save(usd + "/payments", { date: "2026-01-12", amount: 1234, method: "cash" });
  const delivery = { date: "2026-01-10", description: "Ongkir", categoryType: "operational" };
  await save("expenses", { ...delivery, currencyCode: "IDR", amount: 4000 });
  await save("expenses", { ...delivery, currencyCode: "USD", amount: 234 });

  await page.goto("/dashboard/reports/profit-loss");
  const currency = page.getByRole("combobox", { name: "Mata uang" });
  await expect(currency).toHaveValue("IDR");
  async function period(from: string, to: string) {
    await page.getByLabel("Tanggal Mulai").fill(from);
    await page.getByLabel("Tanggal Akhir").fill(to);
    await page.getByRole("button", { name: "Buat Laporan" }).click();
  }
  const amount = (name: string) => page.locator("dl > div").filter({ has: page.getByText(name, { exact: true }) }).locator("dd");
  const gross = page.getByRole("region", { name: "Laba Kotor", exact: true });
  const net = page.getByRole("region", { name: "Laba Bersih", exact: true });
  await period("2026-01-01", "2026-01-31");
  await expect(amount("Pendapatan")).toHaveText(/Rp\s?40\.000/);
  await expect(amount("Harga pokok penjualan (HPP)")).toHaveText(/Rp\s?24\.000/);
  await expect(gross).toContainText(/Rp\s?16\.000/);
  await expect(gross).toContainText("Margin kotor 40%");
  await expect(net).toContainText(/Rp\s?12\.000/);
  await expect(net).toContainText("Margin bersih 30%");
  await expect(page.getByText(/Pajak diterima Rp\s?4\.000/)).toBeVisible();
  await currency.selectOption("USD");
  await expect(page.getByText(/1 baris pada 1 faktur/)).toBeVisible();
  await expect(amount("HPP yang diketahui")).toHaveText(/US\$\s?0,00/);
  await expect(page.getByRole("region", { name: "Laba kotor sementara" })).toContainText(/US\$\s?12,34/);
  const provisional = page.getByRole("region", { name: "Laba bersih sementara" });
  await expect(provisional).toContainText(/US\$\s?10,00/);
  await expect(provisional).toContainText("81,04%");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.route("**/reports/profit-loss?*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await currency.selectOption("IDR");
  await expect(page.getByText("Gagal memuat laporan")).toBeVisible();
  await expect(provisional).toHaveCount(0);
  await page.getByRole("button", { name: "Coba Lagi" }).click();
  await expect(net).toContainText(/Rp\s?12\.000/);
  await period("2026-02-01", "2026-02-28");
  await expect(amount("Harga pokok penjualan (HPP)")).toHaveText(/Rp\s?36\.000/);
  await expect(net).toContainText(/Rp\s?24\.000/);
  await expect(net).toContainText("Margin bersih 40%");
  await period("2026-03-01", "2026-03-31");
  await expect(net).toContainText("Margin bersih —");
  await expect(page.getByText(/pendapatan periode ini nol/)).toBeVisible();
});
