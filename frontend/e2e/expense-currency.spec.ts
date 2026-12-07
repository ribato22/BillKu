import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("mobile expenses keep USD cents and rupiah separate across the entry form, filters, pages and profit and loss", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 800 });
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Expense-currency-test", businessName: "Toko Biaya",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  expect((await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } })).ok()).toBe(true);
  const legacyExpense = { categoryType: "material", description: "Bahan rupiah", amount: 150000, date: "2026-01-01" };
  expect((await page.request.post("/api/v1/expenses", { headers, data: legacyExpense })).ok()).toBe(true);
  for (let i = 0; i < 50; i++) {
    const response = await page.request.post("/api/v1/expenses", { headers,
      data: { ...legacyExpense, description: "Transport " + i, categoryType: "other", amount: 1000, date: "2026-01-02" } });
    expect(response.ok()).toBe(true);
  }
  await page.goto("/dashboard/expenses");
  const picker = page.getByRole("combobox", { name: "Mata uang", exact: true });
  await expect(picker).toHaveValue("USD");
  await page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/Deskripsi/).fill("Kurir dolar");
  const amount = dialog.getByLabel(/Jumlah \(USD\)/);
  await amount.fill("12.501");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  await expect(page.getByText(/maksimal 2 angka desimal/)).toBeVisible();
  await expect(dialog).toBeVisible();
  await amount.fill("12,50");
  await dialog.getByLabel("Tanggal").fill("2026-01-01");
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === "/api/v1/expenses" && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  expect((await saved).ok()).toBe(true);
  const cards = page.locator('[data-slot="card"]');
  const total = cards.filter({ hasText: "Total Pengeluaran" }), count = cards.filter({ hasText: "Jumlah Transaksi" });
  await expect(total).toContainText(/US\$\s?12,50/);
  await expect(page.getByRole("row").filter({ hasText: "Kurir dolar" })).toContainText(/US\$\s?12,50/);
  const report = await page.request.get("/api/v1/reports/profit-loss?currencyCode=USD&from=2026-01-01&to=2026-01-01", { headers });
  expect((await report.json()).data.totalExpenses).toBe(1250);
  await picker.selectOption("IDR");
  await expect(total).toContainText(/Rp\s?200\.000/);
  await expect(count).toContainText("51");
  await expect(page.getByText("Kurir dolar")).toHaveCount(0);
  await page.getByRole("button", { name: "Selanjutnya" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Bahan rupiah" })).toContainText(/Rp\s?150\.000/);
  await expect(count).toContainText("51");
  await page.getByLabel("Dari tanggal").fill("2026-01-01");
  await page.getByLabel("Sampai tanggal").fill("2026-01-01");
  await expect(total).toContainText(/Rp\s?150\.000/);
  await expect(page.getByRole("row")).toHaveCount(2);
  const idr = await page.request.get("/api/v1/reports/profit-loss?currencyCode=IDR&from=2026-01-01&to=2026-01-01", { headers });
  expect((await idr.json()).data.totalExpenses).toBe(150000);
});
