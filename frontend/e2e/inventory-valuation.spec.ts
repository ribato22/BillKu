import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("catalog costs sync after an offline edit and distinguish unknown, zero and foreign costs in the balance sheet", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Toko Persediaan", email: `stock-${randomUUID()}@example.test`, password: "BillKu-browser-test",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: `Bearer ${(await registered.json()).data.accessToken}` };
  const setCurrency = async (code: string) => {
    const result = await request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: code } });
    expect(result.ok()).toBe(true);
  };
  await setCurrency("USD");
  const legacy = await page.request.post("/api/v1/products", { headers, data: {
    name: "Stok lama", price: 1800, trackStock: true, currentStock: 2,
  } });
  expect(legacy.ok()).toBe(true);

  const catalog = "/dashboard/products";
  const report = "/dashboard/reports/balance-sheet";
  const dialog = page.getByRole("dialog");
  const edit = async (name: string) => {
    await page.getByRole("row").filter({ hasText: name }).getByRole("button", { name: /^edit$/i }).click();
  };
  const save = dialog.getByRole("button", { name: /^(simpan|save)$/i });
  const storedProduct = async (name: string) => {
    const response = await page.request.get("/api/v1/products", { headers });
    return (await response.json()).data.find((row: { name: string }) => row.name === name);
  };
  const checkReport = async (inventory: number, missing: number) => {
    const response = await page.request.get("/api/v1/reports/balance-sheet", { headers });
    expect((await response.json()).data).toMatchObject({
      assets: { inventory, total: inventory }, equity: inventory,
      inventoryValuation: { applicable: true, missingCostCount: missing },
    });
  };

  await page.goto(catalog);
  await page.getByRole("button", { name: /^(tambah produk|add product)$/i }).first().click();
  await dialog.locator("#name").fill("Kopi");
  await dialog.locator("#price").fill("10");
  await dialog.locator("#trackStock").check();
  await dialog.locator("#currentStock").fill("3");
  await context.setOffline(true);
  await dialog.locator("#unitCost").fill("-1");
  await dialog.getByRole("button", { name: /^(tambah|add)$/i }).click();
  await expect(page.getByText(/nominal yang valid dalam USD|valid amount in USD/i)).toBeVisible();
  await dialog.locator("#unitCost").fill("7,25");
  await dialog.getByRole("button", { name: /^(tambah|add)$/i }).click();
  await expect(page.getByRole("row").filter({ hasText: "Kopi" })).toContainText(/7[.,]25/);
  await context.setOffline(false);
  await expect.poll(() => storedProduct("Kopi")).toMatchObject({ price: 1000, unitCost: 725, unitCostCurrencyCode: "USD" });
  await page.reload();
  await edit("Kopi");
  await expect(dialog.locator("#unitCost")).toHaveValue("7.25");
  await dialog.getByRole("button", { name: /batal|cancel/i }).click();

  await page.goto(report);
  const warning = page.getByText(/harga perolehan dalam USD belum tersedia|no acquisition cost in USD/i);
  await expect(warning).toContainText(/1 produk|1 product/i);
  await expect(page.getByText(/subtotal aset terhitung|known assets subtotal/i)).toBeVisible();
  await expect(page.getByText(/ekuitas sementara|provisional equity/i).first()).toBeVisible();
  await expect(page.locator('[data-slot="card"]').filter({ hasText: /jumlah stok dikalikan|quantity on hand multiplied/i })).toContainText(/21[.,]75/);
  await checkReport(2175, 1);
  await page.getByRole("combobox").selectOption("EUR");
  await expect(page.getByText(/persediaan dicatat dalam USD|inventory is recorded in USD/i)).toBeVisible();
  await expect(warning).toHaveCount(0);
  await page.getByRole("combobox").selectOption("USD");
  await page.getByRole("link", { name: /lengkapi harga perolehan|update costs/i }).click();

  await edit("Stok lama");
  await expect(dialog.locator("#unitCost")).toHaveValue("");
  await dialog.locator("#unitCost").fill("0");
  await save.click();
  await expect.poll(() => storedProduct("Stok lama")).toMatchObject({ unitCost: 0, unitCostCurrencyCode: "USD" });
  await page.goto(report);
  await expect(page.getByText(/jumlah stok dikalikan|quantity on hand multiplied/i)).toBeVisible();
  await expect(warning).toHaveCount(0);
  await checkReport(2175, 0);
  await page.goto(catalog);
  await edit("Stok lama");
  await expect(dialog.locator("#unitCost")).toHaveValue("0");
  await dialog.locator("#unitCost").fill("");
  await save.click();
  await expect.poll(() => storedProduct("Stok lama")).toMatchObject({ unitCost: null, unitCostCurrencyCode: null });
  await checkReport(2175, 1);

  await setCurrency("IDR");
  await page.reload();
  await edit("Kopi");
  await expect(dialog.locator("#unitCost")).toHaveValue("");
  await expect(dialog.locator("#unitCostHint")).toContainText(/7[.,]25.*IDR/);
  await dialog.locator("#name").fill("Kopi baru");
  await save.click();
  await expect.poll(() => storedProduct("Kopi baru")).toMatchObject({ unitCost: 725, unitCostCurrencyCode: "USD" });
  await checkReport(0, 2);

  await edit("Kopi baru");
  await context.setOffline(true);
  await dialog.locator("#unitCost").fill("9000");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await setCurrency("EUR");
  await context.setOffline(false);
  await expect.poll(() => storedProduct("Kopi baru")).toMatchObject({ unitCost: 9000, unitCostCurrencyCode: "IDR" });
  await checkReport(0, 2);
});
