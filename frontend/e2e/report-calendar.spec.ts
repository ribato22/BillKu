import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ timezoneId: "America/Los_Angeles" });

async function register(page: Page) {
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Uji Kalender", password: "Calendar-test-password",
  } });
  expect(signup.ok()).toBe(true);
  return { Authorization: "Bearer " + (await signup.json()).data.accessToken };
}

test.beforeEach(async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 800 });
});

test("profit and loss shows the applied Jakarta period on a phone outside WIB", async ({ page }) => {
  await register(page);
  await page.clock.setFixedTime(new Date("2025-02-28T17:00:00Z"));
  await page.goto("/dashboard/reports/profit-loss");
  const from = page.getByLabel("Tanggal Mulai"), to = page.getByLabel("Tanggal Akhir");
  await expect(from).toHaveValue("2025-02-01");
  await expect(to).toHaveValue("2025-03-01");
  const period = page.getByText(/^Periode:.*\(WIB\)$/);
  await expect(period).toContainText("1/2/2025 – 1/3/2025");
  await from.fill("2025-03-01");
  await expect(period).toContainText("1/2/2025 – 1/3/2025");
  await page.getByRole("button", { name: "Buat Laporan" }).click();
  await expect(period).toContainText("1/3/2025 – 1/3/2025");
});

test("opening an expense after midnight WIB uses the new month and preserves a chosen earlier date", async ({ page }) => {
  const headers = await register(page);
  await page.clock.setFixedTime(new Date("2025-12-31T16:59:59Z"));
  await page.goto("/dashboard/expenses");
  const add = page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first();
  await expect(add).toBeVisible();
  await page.clock.setFixedTime(new Date("2025-12-31T17:00:00Z"));
  for (const [description, amount, date] of [["Kurir Januari", "12500", "2026-01-01"], ["Kurir Desember", "3500", "2025-12-31"]]) {
    await add.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Tanggal")).toHaveValue("2026-01-01");
    if (date === "2025-12-31") await dialog.getByLabel("Tanggal").fill(date);
    await dialog.getByLabel(/Deskripsi/).fill(description);
    await dialog.getByLabel(/Jumlah/).fill(amount);
    await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
    await expect(dialog).toBeHidden();
    const row = page.getByRole("row").filter({ hasText: description });
    await expect(row).toContainText(date === "2026-01-01" ? "1/1/2026" : "31/12/2025");
    const report = await page.request.get("/api/v1/reports/profit-loss?from=" + date + "&to=" + date, { headers });
    expect(report.ok()).toBe(true);
    expect((await report.json()).data.totalExpenses).toBe(Number(amount));
  }
});

test("a new invoice and its payment reach the new Jakarta month from the phone forms", async ({ page }) => {
  const headers = await register(page);
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Toko Meranti" } });
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Jasa antar", price: 100000 } });
  expect(customer.ok() && product.ok()).toBe(true);
  await page.clock.setFixedTime(new Date("2025-12-31T19:00:00Z"));
  await page.goto("/dashboard/invoices/new");
  await expect(page.locator("#issueDate")).toHaveValue("2026-01-01");
  await expect(page.locator("#dueDate")).toHaveValue("2026-01-31");
  await page.locator("#dueDate").fill("2026-01-15");
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Toko Meranti" }).click();
  await page.getByRole("button", { name: /^tambah item$/i }).click();
  await page.getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /jasa antar/i }).click();
  const created = page.waitForResponse(r => r.url().endsWith("/api/v1/invoices") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Simpan draf", exact: true }).click();
  const invoice = (await (await created).json()).data;
  expect(invoice).toMatchObject({ issueDate: "2026-01-01T00:00:00.000Z", dueDate: "2026-01-15T00:00:00.000Z" });
  const base = "/api/v1/invoices/" + invoice.id;
  expect((await page.request.patch(base + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  await expect(page.getByLabel("Tanggal Pembayaran")).toHaveValue("2026-01-01");
  await page.locator("#amount").fill("50000");
  const recorded = page.waitForResponse(r => r.url().endsWith(base + "/payments") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Simpan Pembayaran" }).click();
  expect((await recorded).ok()).toBe(true);
  const january = await page.request.get("/api/v1/reports/general-ledger?from=2026-01-01&to=2026-01-01", { headers });
  const december = await page.request.get("/api/v1/reports/general-ledger?to=2025-12-31", { headers });
  expect((await january.json()).data.summary).toMatchObject({ totalDebit: invoice.total, totalCredit: 50000, transactionCount: 2 });
  expect((await december.json()).data.summary.transactionCount).toBe(0);
});
