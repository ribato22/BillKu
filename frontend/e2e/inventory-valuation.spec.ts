import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("a reconnect while the first cost acknowledgement is in flight updates the open balance sheet", async ({ page, context }) => {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Stok lintas koneksi", email: randomUUID() + "@example.test", password: "BillKu-browser-test",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function product(name: string, currentStock: number) {
    const response = await page.request.post("/api/v1/products", { headers, data: { name, price: 15000, currentStock, trackStock: true } });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.id;
  }
  const first = await product("Kopi", 1);
  const second = await product("Teh", 2);
  await page.goto("/dashboard/reports/balance-sheet");
  const costs = page.getByRole("link", { name: /lengkapi harga perolehan|update costs/i });
  await costs.click();
  const saveCost = async (name: string, value: string) => {
    const row = page.getByRole("listitem").filter({ hasText: name });
    await row.getByRole("textbox").fill(value);
    await row.getByRole("button", { name: /^(simpan|save)$/i }).click();
    await expect(row).toHaveCount(0);
  };
  let acknowledge!: () => void;
  const held = new Promise<void>(resolve => { acknowledge = resolve; });
  let savedOnServer!: () => void;
  const saved = new Promise<void>(resolve => { savedOnServer = resolve; });
  let secondRequests = 0;
  page.on("request", req => {
    if (req.method() === "PATCH" && new URL(req.url()).pathname === "/api/v1/products/" + second) secondRequests++;
  });
  await page.route("**/api/v1/products/" + first, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    savedOnServer();
    await held;
    await route.fulfill({ response });
  });
  try {
    await saveCost("Kopi", "10000");
    await saved;
    await context.setOffline(true);
    await saveCost("Teh", "4000");
    await expect(page.getByText(/menunggu sinkronisasi|waiting to sync/i)).toBeVisible();
    await context.setOffline(false);
    await page.getByRole("link", { name: /kembali ke neraca|back to balance sheet/i }).click();
    await expect(costs).toBeVisible();
    expect(secondRequests).toBe(0);
  } finally {
    acknowledge();
  }
  const inventory = page.locator('[data-slot="card"]').filter({ hasText: /Nilai persediaan memakai rata-rata tertimbang|Inventory value uses the weighted average cost/i });
  await expect(inventory).toContainText(/18[.,]000/, { timeout: 8000 });
  await expect(costs).toHaveCount(0);
  const report = await page.request.get("/api/v1/reports/balance-sheet", { headers });
  expect((await report.json()).data).toMatchObject({ assets: { inventory: 18000 }, inventoryValuation: { missingCostCount: 0 } });
  expect(secondRequests).toBe(1);
});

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
  await expect(page.locator('[data-slot="card"]').filter({ hasText: /Nilai persediaan memakai rata-rata tertimbang|Inventory value uses the weighted average cost/i })).toContainText(/21[.,]75/);
  await checkReport(2175, 1);
  await page.getByRole("combobox").selectOption("EUR");
  await expect(page.getByText(/belum ada stok dengan harga perolehan|no stock has a recorded cost/i)).toBeVisible();
  await expect(warning).toHaveCount(0);
  await page.getByRole("combobox").selectOption("USD");
  await page.getByRole("link", { name: /lengkapi harga perolehan|update costs/i }).click();

  const oldStock = page.getByRole("listitem").filter({ hasText: "Stok lama" });
  await oldStock.getByRole("textbox").fill("0");
  await oldStock.getByRole("button", { name: /^(simpan|save)$/i }).click();
  await expect.poll(() => storedProduct("Stok lama")).toMatchObject({ unitCost: 0, unitCostCurrencyCode: "USD" });
  await page.getByRole("link", { name: /kembali ke neraca|back to balance sheet/i }).click();
  await expect(page.getByText(/Nilai persediaan memakai rata-rata tertimbang|Inventory value uses the weighted average cost/i)).toBeVisible();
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

test("the balance sheet links to exactly the stocked products needing a cost and updates after the last save", async ({ page, context }) => {
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Katalog Neraca", email: `cost-list-${randomUUID()}@example.test`, password: "BillKu-browser-test",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  const catalog = [
    { name: "Kopi", currentStock: 2 },
    { name: "Teh", currentStock: 1, unitCost: 123, unitCostCurrencyCode: "USD" },
    { name: "Gula", currentStock: 4 },
    { name: "Bonus", currentStock: 1, unitCost: 0 },
    { name: "Susu", currentStock: 2, unitCost: 1000 },
    { name: "Habis", currentStock: 0 },
    { name: "Jasa", currentStock: 5, trackStock: false },
  ];
  for (const product of catalog) {
    const result = await page.request.post("/api/v1/products", { headers,
      data: { price: 15000, trackStock: true, ...product } });
    expect(result.ok()).toBe(true);
  }
  await page.goto("/dashboard/reports/balance-sheet");
  await expect(page.getByText(/harga perolehan dalam IDR belum tersedia|no acquisition cost in IDR/i)).toContainText(/3 produk|3 products/i);
  const catalogRequests = "**/api/v1/products?*";
  await page.route(catalogRequests, route => route.fulfill({ status: 503, body: "{}" }));
  await page.getByRole("link", { name: /lengkapi harga perolehan|update costs/i }).click();
  await expect(page).toHaveURL(/\/products\?filter=missing-cost$/);
  await expect(page.getByText(/gagal memuat data produk|failed to load product data/i)).toBeVisible();
  await page.unroute(catalogRequests);
  await page.getByRole("button", { name: /coba lagi|try again/i }).click();
  const entries = page.locator("section ul").getByRole("listitem");
  await expect(entries).toHaveCount(3);
  await expect(entries).toHaveText([/Gula/, /Kopi/, /Teh/]);
  const businessRequest = "**/api/v1/business";
  await page.route(businessRequest, route => route.fulfill({ status: 503, body: "{}" }));
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/business" && response.status() === 503),
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/products" && response.ok()),
    page.reload(),
  ]);
  await expect(page.getByText(/menunggu mata uang dasar usaha|waiting for the business currency/i)).toBeVisible();
  await expect(entries).toHaveCount(0);
  await page.unroute(businessRequest);
  await page.getByRole("button", { name: /coba lagi|try again/i }).click();
  await expect(entries).toHaveCount(3);
  const search = page.getByRole("searchbox");
  await search.fill("Kopi");
  await expect(entries).toHaveCount(1);
  await expect(page.getByText(/3 produk berstok|3 stocked products/i)).toBeVisible();
  const save = async (name: string, value: string) => {
    const row = entries.filter({ hasText: name });
    await row.getByRole("textbox").fill(value);
    await row.getByRole("button", { name: /^(simpan|save)$/i }).click();
    await expect(row).toHaveCount(0);
  };
  await save("Kopi", "7000");
  await expect(page.getByText(/2 produk berstok|2 stocked products/i)).toBeVisible();
  await expect(page.getByText(/tidak ada hasil|no products match/i)).toBeVisible();
  await search.fill("");
  await save("Teh", "0");
  await context.setOffline(true);
  await save("Gula", "500");
  await expect(page.getByText(/seluruh harga perolehan dalam katalog tersimpan|every stocked product in the saved catalog/i)).toBeVisible();
  await expect(page.getByText(/menunggu sinkronisasi|waiting to sync/i)).toBeVisible();
  await context.setOffline(false);
  await page.getByRole("link", { name: /kembali ke neraca|back to balance sheet/i }).click();
  const inventoryCard = page.locator('[data-slot="card"]').filter({ hasText: /Nilai persediaan memakai rata-rata tertimbang|Inventory value uses the weighted average cost/i });
  await expect(inventoryCard).toContainText(/18[.,]000/);
  await expect(page.getByRole("link", { name: /lengkapi harga perolehan|update costs/i })).toHaveCount(0);
});
