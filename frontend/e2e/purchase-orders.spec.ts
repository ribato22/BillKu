import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("a mobile owner resumes a receipt and a correction across tabs without changing stock twice", async ({ page: initial, context, baseURL }) => {
  let page = initial;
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
  let dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  async function recover(endpoint: string, button: string, kind: string, progress: string) {
    let key = "";
    await page.route(endpoint, async route => {
      key = route.request().postDataJSON().requestId;
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await committed.dispose();
      await route.abort("connectionreset");
    }, { times: 1 });
    await action(button).click();
    await expect(action("Periksa penyimpanan")).toBeEnabled();
    expect(key).toBeTruthy();
    await page.close();
    page = await context.newPage();
    dialog = page.getByRole("dialog");
    const recovery: string[] = [];
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith("/api/v1/purchase-orders") && (req.method() !== "GET" || path.includes("/requests/"))) {
        recovery.push(req.method() + " " + path);
      }
    });
    await page.goto("/dashboard/purchase-orders");
    await action("Periksa penyimpanan").click();
    await expect(dialog).toContainText(progress);
    expect(recovery).toEqual(["GET /api/v1/purchase-orders/requests/" + kind + "/" + key]);
  }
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
  const quantity = dialog.getByLabel("Jumlah diterima kali ini");
  const receive = "**/api/v1/purchase-orders/*/receive";
  // An older client may still try to disable tracking while the order is open.
  const change = await page.request.patch("/api/v1/products/" + product.id, { headers, data: { trackStock: false } });
  expect(change.status()).toBe(409);
  expect((await change.json()).code).toBe("PRODUCT_IN_USE");
  await action("Tutup").click();
  // Simulate a stale read from before tracking was enabled. Let the real API
  // validate the receipt against its current catalog and reload the preview.
  await page.route("**/api/v1/purchase-orders/*", async route => {
    expect(route.request().method()).toBe("GET");
    const res = await route.fetch();
    const json = await res.json();
    json.data.items[0].product.trackStock = false;
    await route.fulfill({ response: res, json });
  }, { times: 1 });
  await page.getByRole("button", { name: /Pemasok Pusat/ }).click();
  await action("Terima barang").click();
  await expect(dialog).toContainText("Stok dan harga perolehan tidak berubah");
  await quantity.fill("3");
  const conflict = page.waitForResponse(receive);
  await action("Simpan penerimaan").click();
  const response = await conflict;
  expect(response.request().postDataJSON().items[0].expectedStockProductId).toBeNull();
  expect(response.status()).toBe(409);
  await expect(dialog).toContainText("0 dari 5 diterima");
  await expect(dialog.getByRole("article")).toHaveCount(0);
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 2, unitCost: 400, trackStock: true });
  await action("Terima barang").click();
  await expect(quantity).toHaveValue("");
  await expect(dialog).toContainText("Stok saat ini 2");
  await quantity.fill("6");
  await expect(action("Simpan penerimaan")).toBeDisabled();
  await quantity.fill("3");
  await recover(receive, "Simpan penerimaan", "receive", "3 dari 5 diterima");
  await expect(dialog.getByRole("article")).toHaveCount(1);
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 5, unitCost: 535, stockValue: "2675", unitCostCurrencyCode: "USD" });
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("2");
  await expect(action("Simpan koreksi")).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill("Satu kemasan ditolak");
  await expect(dialog.getByRole("status")).toContainText("berkurang 1");
  await recover("**/api/v1/purchase-orders/*/receipts/*/corrections", "Simpan koreksi", "receipt-correction", "2 dari 5 diterima");
  await expect(dialog).toContainText("Satu kemasan ditolak");
  expect(await read("products/" + product.id)).toMatchObject({ currentStock: 4 });
  await action("Terima barang").click();
  await action("Isi semua sisa").click();
  await expect(dialog.getByLabel("Jumlah diterima kali ini")).toHaveValue("3");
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

for (const saved of [true, false]) {
  test("a new tab checks a purchase without replay and " + (saved ? "opens the only order" : "can discard a missing draft"), async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const registration = await page.request.post("/api/v1/auth/register", { data: {
      email: randomUUID() + "@example.test", password: "Purchase-order-test", businessName: "Toko Uji",
    } });
    expect(registration.ok()).toBe(true);
    const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
    const product = await page.request.post("/api/v1/products", { headers, data: {
      name: "Teh Earl Grey", price: 22000, currentStock: 1, trackStock: true,
    } });
    expect(product.ok()).toBe(true);
    await page.goto("/dashboard/purchase-orders");
    await page.getByRole("button", { name: "Buat pesanan" }).click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Nama pemasok").fill("Pemasok Teh");
    await form.getByRole("searchbox").fill("Teh");
    await form.getByRole("button", { name: /Teh Earl Grey/ }).click();
    await form.getByLabel("Harga beli (IDR)").fill("12500");
    const path = "/api/v1/purchase-orders";
    const writes: string[] = [];
    const reads: string[] = [];
    context.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith(path)) writes.push(req.postDataJSON().requestId);
      if (req.method() === "GET" && req.url().includes(path + "/requests/")) reads.push(new URL(req.url()).pathname);
    });
    await page.route("**" + path, async route => {
      if (saved) {
        const result = await route.fetch();
        expect(result.ok()).toBe(true);
        await result.dispose();
      }
      await route.abort("connectionreset");
    }, { times: 1 });
    await form.getByRole("button", { name: "Simpan pesanan" }).click();
    await expect(form.getByRole("button", { name: "Periksa penyimpanan" })).toBeEnabled();
    await page.close();
    const next = await context.newPage();
    await next.goto("/dashboard");
    const review = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
    await review.getByRole("button", { name: "Periksa semua" }).click();
    await expect(review).toContainText(saved ? "Sudah tersimpan" : "Belum ditemukan");
    await review.getByRole("link", { name: /Pembelian/ }).click();
    const dialog = next.getByRole("dialog");
    await dialog.getByRole("button", { name: "Periksa penyimpanan" }).click();
    if (saved) {
      await expect(dialog).toContainText("0 dari 1 diterima");
      await expect(dialog).toContainText("Pemasok Teh");
    } else {
      next.once("dialog", prompt => prompt.accept());
      await dialog.getByRole("button", { name: "Buang draf" }).click();
      await expect(dialog).toBeHidden();
    }
    expect(writes).toHaveLength(1);
    expect(reads).toContain(path + "/requests/create/" + writes[0]);
    const orders = await next.request.get(path, { headers });
    expect(orders.ok()).toBe(true);
    expect((await orders.json()).data).toHaveLength(saved ? 1 : 0);
    await next.reload();
    await expect(next.getByRole("button", { name: "Buat pesanan" })).toBeEnabled();
    await expect(dialog).toBeHidden();
  });
}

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
  let attempts = 0;
  page.on("request", request => {
    if (request.method() === "DELETE" && request.url().includes("/products/")) attempts++;
  });
  for (const offline of [false, true]) {
    const product = await post("products", { name: "Kopi Arabika " + (offline ? "A" : "B"),
      price: 30000, trackStock: true, currentStock: 0 });
    await page.goto("/dashboard/products");
    const row = page.getByRole("row").filter({ hasText: product.name });
    await expect(row).toContainText("Tersinkron");
    await expect(row.getByRole("button", { name: "Hapus" })).toBeEnabled();
    // The catalog was loaded before another device used this product.
    const order = await post("purchase-orders", {
      requestId: randomUUID(), vendorName: "Pemasok", orderDate: "2026-12-14",
      items: [{ productId: product.id, description: product.name, qty: 3, unitPrice: 12750 }],
    });
    if (offline) await post("purchase-orders/" + order.id + "/receive", {
      requestId: randomUUID(),
      items: [{ itemId: order.items[0].id, qty: 3, expectedReceivedQty: 0, expectedStockProductId: product.id }],
    });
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
    await expect(page.getByText(/Kopi Arabika . tetap di katalog/)).toBeVisible();
    await expect(page.getByText("Produk berhasil dihapus")).toHaveCount(0);
    await expect(row).toContainText("Tersinkron");
    await expect(row.getByRole("button", { name: "Hapus" })).toBeDisabled();
    await page.reload();
    await expect(row).toContainText("Tersinkron");
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("dialog").locator("#currentStock")).toHaveValue(offline ? "3" : "0");
    await expect(page.getByRole("dialog").locator("#trackStock")).toBeDisabled();
  }
  expect(attempts).toBe(2);
});
