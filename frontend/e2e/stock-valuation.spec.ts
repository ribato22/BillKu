import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-stock-browser-test";
async function register(page: Page) {
  const response = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Toko Uji Stok", email: randomUUID() + "@example.test", password,
  } });
  expect(response.ok()).toBe(true);
  return { Authorization: "Bearer " + (await response.json()).data.accessToken };
}

test("all catalog pages contribute to inventory cost and potential sales in the business currency", async ({ page }) => {
  test.setTimeout(120_000);
  const headers = await register(page);
  expect((await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } })).ok()).toBe(true);
  const products = [
    ...Array.from({ length: 100 }, (_, i) => ({ name: "A Jasa " + i, trackStock: false, currentStock: 9 })),
    { name: "Z Kopi", currentStock: 3, unitCost: 625 },
    { name: "Z Hadiah", currentStock: 1, unitCost: 0 },
    { name: "Z Kosong", currentStock: 0 },
    { name: "Z Tanpa Biaya", currentStock: 2 },
    { name: "Z Mata Uang Lama", currentStock: 1, unitCost: 5000, unitCostCurrencyCode: "IDR" },
  ];
  for (const product of products) {
    const response = await page.request.post("/api/v1/products", { headers, data: { price: 1250, trackStock: true, ...product } });
    expect(response.ok()).toBe(true);
  }
  const stock = "/dashboard/stock";
  const lastPage = "**/api/v1/products?includeArchived=true&page=2&pageSize=100";
  await page.route(lastPage, route => route.fulfill({ status: 503, json: {} }));
  await page.goto(stock);
  await expect(page.getByRole("alert").filter({ hasText: /gagal memuat data stok|failed to load stock data/i })).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await page.unroute(lastPage);
  await page.getByRole("button", { name: /coba lagi|try again/i }).click();

  const cards = page.locator('[data-slot="card"]');
  const costCard = cards.filter({ hasText: /subtotal modal persediaan|known inventory cost subtotal/i });
  const salesCard = cards.filter({ hasText: /nilai jika seluruh|value if all stock/i });
  const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
  await expect(page.getByRole("row")).toHaveCount(6);
  await expect(costCard).toContainText(/\$\s?18[.,]75/);
  await expect(costCard).toContainText(/2 produk berstok|2 stocked products/i);
  await expect(salesCard).toContainText(/\$\s?87[.,]50/);
  await expect(row("Z Kopi")).toContainText(/18[.,]75/);
  await expect(row("Z Hadiah")).toContainText(/\$\s?0[.,]00/);
  await expect(row("Z Kosong").getByRole("cell", { name: /^(kosong|empty)$/i })).toBeVisible();
  await expect(row("Z Kosong").getByRole("cell", { name: /\$\s?0[.,]00/ })).toHaveCount(2);
  for (const name of ["Z Tanpa Biaya", "Z Mata Uang Lama"]) {
    await expect(row(name)).toContainText(/belum ada dalam USD|unavailable in USD/i);
  }
  const checkBalanceSheet = async (inventory: number) => {
    const response = await page.request.get("/api/v1/reports/balance-sheet", { headers });
    expect(response.ok()).toBe(true);
    expect((await response.json()).data).toMatchObject({
      assets: { inventory }, currencyCode: "USD", inventoryValuation: { missingCostCount: 2 },
    });
  };
  await checkBalanceSheet(1875);
  await row("Z Kopi").getByRole("button", { name: /^(masuk|in)$/i }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("spinbutton").fill("1");
  await dialog.getByRole("button", { name: /tambah stok|add stock/i }).click();
  await expect(costCard).toContainText(/\$\s?25[.,]00/);
  await expect(salesCard).toContainText(/\$\s?100[.,]00/);
  await checkBalanceSheet(2500);
  await costCard.getByRole("link").click();
  const entries = page.locator("section ul").getByRole("listitem");
  await expect(entries).toHaveText([/Z Mata Uang Lama/, /Z Tanpa Biaya/]);
  for (const name of ["Z Mata Uang Lama", "Z Tanpa Biaya"]) {
    const entry = entries.filter({ hasText: name });
    await entry.getByRole("textbox").fill("0");
    await entry.getByRole("button", { name: /^(simpan|save)$/i }).click();
    await expect(entry).toHaveCount(0);
  }
  await expect.poll(async () => {
    const report = await page.request.get("/api/v1/reports/balance-sheet", { headers });
    return (await report.json()).data.inventoryValuation.missingCostCount;
  }).toBe(0);
  await page.goto(stock);
  const complete = cards.filter({ hasText: /sesuai neraca|as on the balance sheet/i });
  await expect(complete).toContainText(/\$\s?25[.,]00/);
  await expect(complete.getByRole("link")).toHaveCount(0);
});

for (const role of ["admin", "staff"] as const) {
  test(`the ${role} catalog on an owner's browser hides costs and preserves selling prices`, async ({ page }) => {
    const headers = await register(page);
    const response = await page.request.post("/api/v1/products", { headers,
      data: { name: "Teh grosir", price: 20000, currentStock: 4, trackStock: true, unitCost: 12345 } });
    expect(response.ok()).toBe(true);
    const { id } = (await response.json()).data;
    const catalog = "/dashboard/products";
    await page.goto(catalog);
    const row = page.getByRole("row").filter({ hasText: "Teh grosir" });
    await expect(row).toContainText(/12[.,]345/);
    const email = randomUUID() + "@example.test";
    const invite = await page.request.post("/api/v1/team/invite", { headers, data: { email, role } });
    expect(invite.ok()).toBe(true);
    const invitePath = (await invite.json()).data.invitePath as string;
    const token = new URLSearchParams(invitePath.split("#")[1]).get("token");
    const accepted = await page.request.post("/api/v1/auth/accept-invite", { data: { email, password, token } });
    expect(accepted.ok()).toBe(true);
    await page.goto(catalog + "?filter=missing-cost");
    await expect(row).toContainText(/20[.,]000/);
    await expect(row).not.toContainText(/12[.,]345|harga perolehan|acquisition cost/i);
    await expect(row.getByRole("button", { name: /arsipkan|archive/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /kembali ke neraca|back to balance sheet/i })).toHaveCount(0);
    if (role === "admin") {
      await row.getByRole("button", { name: /^edit$/i }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.locator("#unitCost")).toHaveCount(0);
      await dialog.locator("#price").fill("21000");
      const updated = page.waitForRequest(request => request.url().endsWith("/products/" + id) && request.method() === "PATCH");
      await dialog.getByRole("button", { name: /^(simpan|save)$/i }).click();
      const patch = (await updated).postDataJSON();
      expect(patch).not.toHaveProperty("unitCost");
      expect(patch).not.toHaveProperty("unitCostCurrencyCode");
      await expect.poll(async () => {
        const saved = await page.request.get("/api/v1/products/" + id, { headers });
        return (await saved.json()).data;
      }).toMatchObject({ price: 21000, unitCost: 12345 });
    } else {
      await expect(row.getByRole("button", { name: /^edit$/i })).toHaveCount(0);
    }
  });
}
