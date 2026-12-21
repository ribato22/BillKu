import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const catalog = "/dashboard/products";
const name = "Biji kopi Gayo";
const row = (page: Page) => page.getByRole("row").filter({ hasText: name });

async function setup(page: Page, baseURL: string, currentStock: number) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const register = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Toko Gayo", password: "BillKu-archive-test",
  } });
  expect(register.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await register.json()).data.accessToken };
  const response = await page.request.post("/api/v1/products", { headers, data: {
    name, price: 25000, trackStock: true, currentStock, unitCost: 10000,
  } });
  expect(response.ok()).toBe(true);
  const { id } = (await response.json()).data;
  await page.goto(catalog);
  await expect(row(page)).toContainText("Tersinkron");
  return { headers, endpoint: "/api/v1/products/" + id };
}

test("mobile archive keeps inventory and cards but hides a product from new invoices until restored", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { headers, endpoint } = await setup(page, baseURL!, 3);
  const archive = row(page).getByRole("button", { name: "Arsipkan" });
  const dialog = page.getByRole("dialog");
  await expect(row(page).getByRole("button", { name: "Hapus" })).toBeDisabled();
  await row(page).getByRole("button", { name: "Edit" }).click();
  await expect(dialog.locator("#trackStock")).toBeDisabled();
  await expect(dialog).toContainText(/pelacakan stok tetap aktif/i);
  await dialog.getByRole("button", { name: "Batal" }).click();
  await context.setOffline(true);
  await expect(archive).toBeDisabled();
  await context.setOffline(false);
  await archive.click();
  await expect(dialog).toContainText(name);
  await expect(dialog).toContainText("3 pcs");
  await dialog.getByRole("button", { name: "Arsipkan", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  await page.getByRole("tab", { name: /Arsip/ }).click();
  await expect(row(page).getByRole("button", { name: "Pulihkan" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const report = async () => (await (await page.request.get("/api/v1/reports/balance-sheet", { headers })).json()).data;
  expect((await report()).assets.inventory).toBe(30000);
  await page.goto("/dashboard/stock");
  await expect(row(page)).toContainText(/diarsipkan/i);
  await expect(row(page)).toContainText(/30[.,]000/);
  await row(page).getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog).toContainText("Saldo awal");
  async function picker() {
    await page.goto("/dashboard/invoices/new");
    await page.getByRole("button", { name: /tambah item/i }).click();
    await page.getByRole("button", { name: /pilih produk/i }).last().click();
  }
  await picker();
  await expect(dialog).toContainText(/belum ada produk/i);
  await expect(dialog).not.toContainText(name);
  await page.goto(catalog);
  await page.getByRole("tab", { name: /Arsip/ }).click();
  // The server restored it. A lost reply must trigger a read, never another PATCH.
  let writes = 0;
  await page.route("**" + endpoint + "/archive", async route => {
    writes++;
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  });
  await row(page).getByRole("button", { name: "Pulihkan" }).click();
  await dialog.getByRole("button", { name: "Pulihkan", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  await page.getByRole("tab", { name: /Aktif/ }).click();
  await expect(row(page)).toContainText("Tersinkron");
  expect(writes).toBe(1);
  await picker();
  await expect(dialog).toContainText(name);
  expect((await report()).assets.inventory).toBe(30000);
});

async function receiveStock(page: Page, headers: Record<string, string>, endpoint: string) {
  const productId = endpoint.split("/").pop();
  const order = await page.request.post("/api/v1/purchase-orders", { headers, data: {
    requestId: randomUUID(), vendorName: "Koperasi", orderDate: "2026-12-14", paymentTerms: "credit",
    items: [{ productId, description: name, qty: 10, unitPrice: 20000 }],
  } });
  expect(order.ok()).toBe(true);
  const { id, items } = (await order.json()).data;
  const delivery = await page.request.post("/api/v1/purchase-orders/" + id + "/receive", { headers, data: {
    requestId: randomUUID(), items: [{ itemId: items[0].id, qty: 10, expectedReceivedQty: 0, expectedStockProductId: productId }],
  } });
  expect(delivery.ok()).toBe(true);
}

test("an offline cost-only edit preserves the newer selling price after a stock receipt", async ({ page, context, baseURL }) => {
  const { headers, endpoint } = await setup(page, baseURL!, 10);
  const now = new Date();
  const month = new Date(now.getTime() + 7 * 3600000).toISOString().slice(0, 7);
  const start = Date.parse(month + "-01T00:00:00+07:00");
  await page.clock.setFixedTime(start);
  await row(page).getByRole("button", { name: "Edit", exact: true }).click();
  await context.setOffline(true);
  const dialog = page.getByRole("dialog");
  await dialog.locator("#unitCost").fill("11000");
  await dialog.getByRole("button", { name: "Simpan" }).click();
  await expect(row(page)).toContainText("Menunggu");
  const change = await page.request.patch(endpoint, { headers, data: { price: 31000, unit: "pak" } });
  expect(change.ok()).toBe(true);
  await receiveStock(page, headers, endpoint);
  await context.setOffline(false);
  await expect(row(page).getByRole("button", { name: "Tinjau harga perolehan" })).toBeEnabled();
  const saved = (await (await page.request.get(endpoint, { headers })).json()).data;
  expect(saved).toMatchObject({ price: 31000, unit: "pak", currentStock: 20, unitCost: 15000, stockValue: "300000" });
  await expect(row(page)).toContainText("31.000");
  // A proposal made exactly at midnight in Jakarta must not block the previous month.
  await page.clock.setFixedTime(now);
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const previous = new Date(start - 1).toISOString().slice(0, 7);
  await expect(dialog.getByRole("button", { name: "Kunci " + previous, exact: true })).toBeEnabled();
  await expect(dialog).not.toContainText("Selesaikan tinjauan HPP");
});

for (const apply of [false, true]) {
  test("offline cost after receiving stock needs owner review to " + (apply ? "revalue" : "keep the weighted cost"),
    async ({ page, context, baseURL }) => {
      await page.setViewportSize({ width: 360, height: 720 });
      const { headers, endpoint } = await setup(page, baseURL!, 10);
      const product = async () => (await (await page.request.get(endpoint, { headers })).json()).data;
      const report = async () => (await (await page.request.get("/api/v1/reports/balance-sheet", { headers })).json()).data;
      const dialog = page.getByRole("dialog");
      await row(page).getByRole("button", { name: "Edit", exact: true }).click();
      await context.setOffline(true);
      await dialog.locator("#price").fill("27000");
      await dialog.locator("#unitCost").fill("11000");
      await dialog.getByRole("button", { name: "Simpan" }).click();
      await expect(row(page)).toContainText("Menunggu");
      await receiveStock(page, headers, endpoint);
      expect((await report()).assets.inventory).toBe(300000);
      await context.setOffline(false);
      await expect.poll(async () => (await product()).price).toBe(27000);
      expect(await product()).toMatchObject({ unitCost: 15000, currentStock: 20, stockValue: "300000" });
      const review = page.getByRole("button", { name: /Tinjau harga perolehan/i });
      await expect(review).toBeVisible();
      await page.reload();
      await review.click();
      await expect(dialog).toContainText("300.000");
      await expect(dialog).toContainText("220.000");
      await expect(dialog).toContainText("80.000");
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (apply) {
        await expect(dialog.getByRole("button", { name: /Terapkan harga saya/i })).toBeDisabled();
        await dialog.getByRole("checkbox", { name: /sudah memeriksa dampak/i }).check();
      }
      await dialog.getByRole("button", { name: apply ? /Terapkan harga saya/i : /Pertahankan harga terbaru/i }).click();
      await expect(review).toHaveCount(0);
      await expect.poll(async () => (await report()).assets.inventory).toBe(apply ? 220000 : 300000);
      await page.reload();
      await expect(row(page)).toContainText("Tersinkron");
      await expect(review).toHaveCount(0);
      expect(await product()).toMatchObject({ unitCost: apply ? 11000 : 15000, currentStock: 20, price: 27000 });
    });
}

for (const apply of [false, true]) {
  test("WIB closing follows a cost conflict across tabs until " + (apply ? "the approved cost syncs" : "the owner keeps current cost"),
    async ({ page, context, baseURL }) => {
      await page.setViewportSize({ width: 360, height: 720 });
      const { headers, endpoint } = await setup(page, baseURL!, 10);
      const now = new Date();
      const month = new Date(now.getTime() + 7 * 3600000).toISOString().slice(0, 7);
      const start = Date.parse(month + "-01T00:00:00+07:00");
      const previous = new Date(start - 1).toISOString().slice(0, 7);
      const dialog = page.getByRole("dialog");
      await row(page).getByRole("button", { name: "Edit", exact: true }).click();
      await context.setOffline(true);
      await page.clock.setFixedTime(start - 1);
      await dialog.locator("#unitCost").fill("11000");
      await dialog.getByRole("button", { name: "Simpan" }).click();
      await expect(row(page)).toContainText("Menunggu");
      await page.clock.setFixedTime(now);
      await receiveStock(page, headers, endpoint);
      await context.setOffline(false);
      await expect(row(page).getByRole("button", { name: "Tinjau harga perolehan" })).toBeEnabled();
      await page.goto("/dashboard");
      const costs = page.getByRole("region", { name: "HPP perlu ditinjau" });
      await expect(costs).toContainText(name, { timeout: 5500 });
      for (const amount of ["300.000", "220.000", "80.000"]) await expect(costs).toContainText(amount);
      const other = await context.newPage();
      await other.goto("/dashboard/reports/profit-loss");
      await other.getByRole("button", { name: "Tutup buku", exact: true }).click();
      const closing = other.getByRole("dialog");
      const lock = closing.getByRole("button", { name: "Kunci " + previous, exact: true });
      await expect(closing).toContainText("Selesaikan tinjauan HPP");
      await expect(lock).toBeDisabled();
      await costs.getByRole("link", { name: new RegExp(name) }).click();
      await page.getByRole("button", { name: "Tinjau harga perolehan" }).click();
      if (apply) {
        await page.route("**" + endpoint, route => route.request().method() === "PATCH"
          ? route.abort("connectionreset") : route.continue());
        await dialog.getByRole("checkbox", { name: /sudah memeriksa dampak/i }).check();
      }
      await dialog.getByRole("button", { name: apply ? /Terapkan harga saya/i : /Pertahankan harga terbaru/i }).click();
      if (apply) {
        await expect(closing).toContainText("Tunggu sinkronisasi HPP");
        await expect(lock).toBeDisabled();
        await page.unroute("**" + endpoint);
        await page.reload();
      }
      await expect(lock).toBeEnabled();
      await page.goto("/dashboard");
      await expect(costs).toHaveCount(0);
      expect((await (await page.request.get(endpoint, { headers })).json()).data.unitCost).toBe(apply ? 11000 : 15000);
    });
}

test("a second device can invalidate a reviewed cost without losing a queued price or clearing the new value", async ({ page, context, baseURL }) => {
  const { headers, endpoint } = await setup(page, baseURL!, 5);
  const product = async () => (await (await page.request.get(endpoint, { headers })).json()).data;
  const dialog = page.getByRole("dialog");
  await row(page).getByRole("button", { name: "Edit", exact: true }).click();
  await context.setOffline(true);
  await dialog.locator("#unitCost").fill("");
  await dialog.locator("#price").fill("24000");
  await dialog.getByRole("button", { name: "Simpan" }).click();
  await expect(row(page)).toContainText("Menunggu");
  async function addStock(expectedStock: number) {
    const result = await page.request.post(endpoint + "/adjust-stock", { headers,
      data: { requestId: randomUUID(), expectedStock, adjustment: 1, reason: "Pemeriksaan ulang" } });
    expect(result.ok()).toBe(true);
  }
  await addStock(5);
  await context.setOffline(false);
  const review = page.getByRole("button", { name: /Tinjau harga perolehan/i });
  await expect(review).toBeEnabled();
  await review.click();
  await expect(dialog).toContainText("60.000");
  await addStock(6);
  await dialog.getByRole("checkbox", { name: /sudah memeriksa dampak/i }).check();
  await dialog.getByRole("button", { name: /Terapkan harga saya/i }).click();
  await expect(dialog).toHaveCount(0);
  await expect(review).toBeEnabled();
  await review.click();
  await expect(dialog).toContainText("70.000");
  await dialog.getByRole("button", { name: /Pertahankan harga terbaru/i }).click();
  await expect(review).toHaveCount(0);
  expect(await product()).toMatchObject({ price: 24000, currentStock: 7, stockValue: "70000", unitCost: 10000 });
});

test("a stock increase while offline keeps tracking on and preserves other queued product edits", async ({ page, context, baseURL }) => {
  const { headers, endpoint } = await setup(page, baseURL!, 0);
  const edit = row(page).getByRole("button", { name: "Edit", exact: true });
  await edit.click();
  await context.setOffline(true);
  const dialog = page.getByRole("dialog");
  await dialog.locator("#trackStock").uncheck();
  await dialog.locator("#price").fill("26000");
  await dialog.getByRole("button", { name: "Simpan" }).click();
  await expect(row(page)).toContainText("Menunggu");
  await expect(row(page).getByRole("button", { name: "Arsipkan" })).toBeDisabled();
  const change = await page.request.post(endpoint + "/adjust-stock", { headers,
    data: { requestId: randomUUID(), expectedStock: 0, adjustment: 5, reason: "Koreksi hitung" } });
  expect(change.ok()).toBe(true);
  await context.setOffline(false);
  await expect(page.getByText(/pelacakan stok.*tetap aktif/i).first()).toBeVisible();
  await expect(row(page)).toContainText("Tersinkron");
  await expect.poll(async () => (await (await page.request.get(endpoint, { headers })).json()).data)
    .toMatchObject({ price: 26000, currentStock: 5, trackStock: true });
  await page.reload();
  await edit.click();
  await expect(dialog.locator("#trackStock")).toBeChecked();
  await expect(dialog.locator("#currentStock")).toHaveValue("5");
});
