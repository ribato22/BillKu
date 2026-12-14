import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("a mobile owner receives a purchase in stages, retries after reload and corrects stock once", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Purchase-order-test", businessName: "Kedai Uji",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  expect((await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } })).ok()).toBe(true);
  const created = await page.request.post("/api/v1/products", { headers, data: {
    name: "Z Kopi", price: 1299, trackStock: true, currentStock: 2, unitCost: 400,
  } });
  expect(created.ok()).toBe(true);
  const product = (await created.json()).data;
  async function read(endpoint: string) {
    const response = await page.request.get("/api/v1/" + endpoint, { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Buka atau tutup menu" }).click();
  await page.getByRole("button", { name: "Operasional", exact: true }).click();
  await page.getByRole("link", { name: "Pembelian", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/purchase-orders$/);

  // A page of untracked services must not hide the stock item on the next page.
  const catalog = "**/api/v1/products?page=*&pageSize=100";
  await page.route(catalog, route => {
    const first = new URL(route.request().url()).searchParams.get("page") === "1";
    return route.fulfill({ json: { data: first ? Array.from({ length: 100 }, (_, id) => ({
      ...product, id: "service-" + id, name: "Jasa " + id, trackStock: false,
    })) : [product], meta: { total: 101 } } });
  });
  await page.getByRole("button", { name: "Buat pesanan" }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await dialog.getByLabel("Nama pemasok").fill("Pemasok Pusat");
  await dialog.getByRole("searchbox").fill("Kopi");
  await dialog.getByRole("button", { name: /Z Kopi/ }).click();
  await page.unroute(catalog);
  await dialog.getByRole("spinbutton", { name: "Jumlah" }).fill("5");
  await dialog.getByLabel("Harga beli (USD)").fill("6,25");
  await expect(dialog).toContainText(/31[.,]25/);
  await expect(action("Simpan pesanan")).toBeInViewport({ ratio: 1 });
  const createOrder = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/v1/purchase-orders"));
  await action("Simpan pesanan").click();
  expect((await createOrder).postDataJSON().items[0].expectedStockProductId).toBe(product.id);
  await expect(dialog).toContainText("0 dari 5 diterima");
  await action("Tandai dipesan").click();
  await expect(dialog).toContainText("Dipesan");
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 2, unitCost: 400 });
  await action("Terima barang").click();
  const quantity = dialog.getByLabel("Jumlah diterima kali ini");
  const receive = "**/api/v1/purchase-orders/*/receive";
  // A second tab changes stock tracking after the owner has seen the impact preview.
  for (const previewTracked of [true, false]) {
    await expect(dialog).toContainText(previewTracked ? "Stok saat ini 2" : "Stok dan harga perolehan tidak berubah");
    await quantity.fill("3");
    const trackStock = !previewTracked;
    const change = await page.request.patch("/api/v1/products/" + product.id, { headers, data: { trackStock } });
    expect(change.ok()).toBe(true);
    const conflict = page.waitForResponse(receive);
    await action("Simpan penerimaan").click();
    const response = await conflict;
    expect(response.request().postDataJSON().items[0].expectedStockProductId).toBe(previewTracked ? product.id : null);
    expect(response.status()).toBe(409);
    await expect(dialog).toContainText("0 dari 5 diterima");
    await expect(dialog.getByRole("article")).toHaveCount(0);
    expect(await read("products/" + product.id)).toMatchObject({ currentStock: 2, unitCost: 400, trackStock });
    await action("Terima barang").click();
    await expect(quantity).toHaveValue("");
  }
  await expect(dialog).toContainText("Stok saat ini 2");
  await quantity.fill("6");
  await expect(action("Simpan penerimaan")).toBeDisabled();
  await quantity.fill("3");
  let submitted: unknown;
  await page.route(receive, async route => {
    submitted = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan penerimaan").click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  const replay = page.waitForRequest(receive);
  await action("Periksa penyimpanan").click();
  expect((await replay).postDataJSON()).toEqual(submitted);
  await expect(dialog).toContainText("3 dari 5 diterima");
  await expect(dialog.getByRole("article")).toHaveCount(1);
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 5, unitCost: 535, stockValue: "2675", unitCostCurrencyCode: "USD" });
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("2");
  await expect(action("Simpan koreksi")).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill("Satu kemasan ditolak");
  await expect(dialog.getByRole("status")).toContainText("berkurang 1");
  await action("Simpan koreksi").click();
  await expect(dialog).toContainText("2 dari 5 diterima");
  await expect(dialog).toContainText("Satu kemasan ditolak");
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 4 });
  await action("Terima barang").click();
  await action("Isi semua sisa").click();
  await expect(quantity).toHaveValue("3");
  await action("Simpan penerimaan").click();
  await expect(dialog).toContainText("Diterima lengkap");
  await expect(action("Terima barang")).toHaveCount(0);
  await expect(dialog.getByRole("article")).toHaveCount(2);
  await action("Tutup").click();
  await page.reload();
  await page.getByRole("button", { name: /Pemasok Pusat/ }).click();
  await expect(dialog).toContainText("5 dari 5 diterima");
  await expect(dialog).toContainText("Dikoreksi dari 3 menjadi 2");
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 7, unitCost: 561, stockValue: "3925" });
  expect(await read("reports/balance-sheet")).toMatchObject({ assets: { inventory: 3925 }, currencyCode: "USD" });
  await page.goto("/dashboard/reports/balance-sheet");
  await expect(page.locator('[data-slot="card"]').filter({ hasText: "Persediaan" }).first()).toContainText(/39[.,]25/);
});

test("a product needed for a purchase returns to the catalog after rejected online and offline deletions", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Purchase-order-test", businessName: "Katalog Pembelian",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function post(endpoint: string, data: object) {
    const response = await page.request.post("/api/v1/" + endpoint, { headers, data });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  const product = await post("products", { name: "Kopi Arabika", price: 30000, trackStock: true, currentStock: 1 });
  const order = await post("purchase-orders", {
    requestId: randomUUID(), vendorName: "Pemasok", orderDate: "2026-12-14",
    items: [{ productId: product.id, description: product.name, qty: 3, unitPrice: 12750 }],
  });
  const row = page.getByRole("row").filter({ hasText: product.name });
  let attempts = 0;
  page.on("request", request => {
    if (request.method() === "DELETE" && request.url().endsWith("/products/" + product.id)) attempts++;
  });
  await page.goto("/dashboard/products");
  for (const offline of [false, true]) {
    await expect(row).toContainText("Synced");
    if (offline) await context.setOffline(true);
    page.once("dialog", dialog => dialog.accept());
    const deletion = page.waitForResponse(response => response.request().method() === "DELETE" &&
      response.url().endsWith("/products/" + product.id));
    await row.getByRole("button", { name: "Hapus" }).click();
    if (offline) {
      await expect(row).toHaveCount(0);
      await expect(page.getByText("Penghapusan produk menunggu konfirmasi server.")).toBeVisible();
      await context.setOffline(false);
    }
    expect((await deletion).status()).toBe(409);
    await expect(page.getByText(/Kopi Arabika tetap di katalog karena masih diperlukan/)).toBeVisible();
    await expect(page.getByText("Produk berhasil dihapus")).toHaveCount(0);
    await expect(row).toContainText("Synced");
    await page.reload();
    await expect(row).toContainText("Synced");
    if (!offline) {
      await post("purchase-orders/" + order.id + "/receive", {
        requestId: randomUUID(),
        items: [{ itemId: order.items[0].id, qty: 3, expectedReceivedQty: 0, expectedStockProductId: product.id }],
      });
    }
  }
  await row.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("dialog").locator("#currentStock")).toHaveValue("4");
  expect(attempts).toBe(2);
});
