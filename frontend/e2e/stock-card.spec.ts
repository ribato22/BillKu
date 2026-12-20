import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("mobile stock card values purchases, checks a lost count without posting and rejects a stale adjustment", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Stock-card-mobile-test", businessName: "Toko Stok",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function post(endpoint: string, data: object) {
    const response = await page.request.post("/api/v1/" + endpoint, { headers, data });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  const product = await post("products", { name: "Kopi Flores", price: 96000, currentStock: 0, unit: "pak", trackStock: true });
  const path = "products/" + product.id;
  async function card() {
    const response = await page.request.get("/api/v1/" + path + "/stock-card?page=1&limit=30", { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  async function receive(qty: number, unitPrice: number) {
    const order = await post("purchase-orders", {
      requestId: randomUUID(), vendorName: "Pemasok Kopi", orderDate: "2026-12-14", currencyCode: "IDR",
      items: [{ productId: product.id, expectedStockProductId: product.id, description: product.name, qty, unitPrice }],
    });
    await post("purchase-orders/" + order.id + "/receive", {
      requestId: randomUUID(), items: [{ itemId: order.items[0].id, qty, expectedReceivedQty: 0, expectedStockProductId: product.id }],
    });
  }
  await receive(10, 50000);
  await receive(10, 70000);
  const before = (await card()).product;
  expect(before).toMatchObject({ currentStock: 20, unitCost: 60000, unitCostCurrencyCode: "IDR" });
  expect(String(before.stockValue)).toBe("1200000");
  await page.goto("/dashboard/stock");
  const row = page.getByRole("row").filter({ hasText: product.name });
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await expect(row).toContainText(/1[.,]200[.,]000/);
  await row.getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog.locator("dl")).toContainText(/60[.,]000/);
  await expect(dialog.locator("dl")).toContainText(/1[.,]200[.,]000/);
  await expect(dialog.getByRole("listitem").filter({ hasText: "Penerimaan pembelian" })).toHaveCount(2);
  await expect(action("Hitung stok fisik")).toBeInViewport({ ratio: 1 });
  await action("Hitung stok fisik").click();
  await dialog.getByLabel("Jumlah fisik").fill("18");
  await expect(action("Simpan hasil hitung")).toBeDisabled();
  await dialog.getByLabel("Alasan penghitungan").fill("Dua bungkus rusak");
  await expect(dialog.getByRole("status")).toContainText("-2 pak");
  await expect(action("Simpan hasil hitung")).toBeInViewport({ ratio: 1 });
  const countUrl = "**/api/v1/" + path + "/stock-count";
  let attempt: unknown;
  await page.route(countUrl, async route => {
    attempt = route.request().postDataJSON();
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan hasil hitung").click();
  await expect(action("Periksa penyimpanan stok")).toBeVisible();
  expect(attempt).toMatchObject({ actualStock: 18, expectedStock: 20, reason: "Dua bungkus rusak", requestId: expect.any(String) });
  await page.reload();
  const checks: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/" + path + "/stock-requests/") || req.url().endsWith("/stock-count")) checks.push(req.method());
  });
  await action("Periksa penyimpanan stok").click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Dua bungkus rusak" })).toHaveCount(1);
  expect(checks).toEqual(["GET"]);
  await expect(dialog.locator("dl")).toContainText(/1[.,]080[.,]000/);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(row).toContainText(/1[.,]080[.,]000/);
  await row.getByRole("button", { name: "Keluar", exact: true }).click();
  await dialog.getByRole("spinbutton").fill("3");
  await post(path + "/adjust-stock", { adjustment: 1, expectedStock: 18, requestId: randomUUID(), reason: "Satu paket kembali" });
  const stale = page.waitForResponse("**/api/v1/" + path + "/adjust-stock");
  await action("Kurangi Stok").click();
  expect((await stale).status()).toBe(409);
  await expect(dialog.getByRole("alert")).toContainText("Stok sudah berubah");
  await expect(dialog.locator("dl")).toContainText("19 pak");
  await expect(dialog.getByRole("listitem").first()).toContainText("Satu paket kembali");
  const updated = await card();
  expect(updated.product).toMatchObject({ currentStock: 19, unitCost: 60000 });
  expect(updated.entries.filter((entry: { kind: string }) => entry.kind === "count")).toHaveLength(1);

  // A rounded average of 60,000 must not erase the last rupiah from either total.
  await receive(1, 60001);
  await page.reload();
  await expect(row).toContainText(/1[.,]200[.,]001/);
  const value = page.locator('[data-slot="card"]').filter({ hasText: "sesuai Neraca" });
  await expect(value).toContainText(/1[.,]200[.,]001/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const saved of [true, false]) {
  test("stock adjustment after closing a tab " + (saved ? "opens the actual stock card without a second increase" : "requires a fresh check and explicit resend"),
    async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
      const registration = await page.request.post("/api/v1/auth/register", { data: {
        email: randomUUID() + "@example.test", password: "Stock-recovery-226", businessName: "Warung Melati",
      } });
      const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
      const created = await page.request.post("/api/v1/products", { headers, data: {
        name: "Kopi Melati", price: 19000, currentStock: 10, unit: "pak", unitCost: 10000, trackStock: true,
      } });
      const path = "/api/v1/products/" + (await created.json()).data.id;
      const writes: object[] = [];
      context.on("request", req => {
        if (req.url().endsWith(path + "/adjust-stock")) writes.push(req.postDataJSON());
      });
      await page.route("**" + path + "/adjust-stock", async route => {
        if (saved) {
          const committed = await route.fetch();
          expect(committed.ok()).toBeTruthy();
          await committed.dispose();
        }
        await route.abort("connectionreset");
      }, { times: 1 });
      await page.goto("/dashboard/stock");
      await page.getByRole("row").filter({ hasText: "Kopi Melati" }).getByRole("button", { name: "Masuk", exact: true }).click();
      const form = page.getByRole("dialog");
      await form.getByRole("spinbutton").fill("3");
      await form.getByLabel("Catatan").fill("Tambahan gudang");
      await form.getByRole("button", { name: "Tambah Stok" }).click();
      await expect(form.getByRole("button", { name: "Periksa penyimpanan stok" })).toBeVisible();
      await page.close();
      const next = await context.newPage();
      await next.goto("/dashboard");
      const review = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
      await review.getByRole("button", { name: "Periksa semua" }).click();
      await expect(review).toContainText(saved ? "Sudah tersimpan" : "Belum ditemukan");
      await review.getByRole("link", { name: /Penyesuaian stok/ }).click();
      const dialog = next.getByRole("dialog");
      await expect(dialog).toContainText("Tambahan gudang");
      const button = (name: string) => dialog.getByRole("button", { name, exact: true });
      await button("Periksa penyimpanan stok").click();
      if (!saved) {
        await expect(button("Kirim ulang")).toBeEnabled();
        await next.route("**" + path + "/stock-requests/*", route => route.abort(), { times: 1 });
        next.once("dialog", prompt => prompt.accept());
        await button("Buang draf").click();
        await expect(button("Periksa penyimpanan stok")).toBeEnabled();
        await button("Periksa penyimpanan stok").click();
        await expect(button("Kirim ulang")).toBeEnabled();
        expect(writes).toHaveLength(1);
        await button("Kirim ulang").click();
      }
      await expect(dialog.locator("dl")).toContainText("13 pak");
      const { data } = await (await next.request.get(path + "/stock-card", { headers })).json();
      expect(data.product).toMatchObject({ currentStock: 13, unitCost: 10000 });
      expect(String(data.product.stockValue)).toBe("130000");
      expect(data.entries.filter((r: { kind: string }) => r.kind === "adjustment")).toHaveLength(1);
      expect(writes).toHaveLength(saved ? 1 : 2);
      if (!saved) expect(writes[1]).toEqual(writes[0]);
      await next.goto("/dashboard");
      await expect(next.getByRole("heading", { name: "Ringkasan usaha" })).toBeVisible();
      await expect(review).toHaveCount(0);
    });
}

test("staff can read selling prices without receiving the owner's stock values or stock card", async ({ page }) => {
  const password = "Stock-card-role-test";
  const owner = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password, businessName: "Toko Stok Privat",
  } });
  expect(owner.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await owner.json()).data.accessToken };
  const created = await page.request.post("/api/v1/products", { headers, data: {
    name: "Kopi Toraja", price: 90000, currentStock: 5, unitCost: 60000, trackStock: true,
  } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()).data;
  const email = randomUUID() + "@example.test";
  const invite = await page.request.post("/api/v1/team/invite", { headers, data: { email, role: "staff" } });
  expect(invite.ok()).toBe(true);
  const token = new URLSearchParams((await invite.json()).data.invitePath.split("#")[1]).get("token");
  const staff = await page.request.post("/api/v1/auth/accept-invite", { data: { email, password, token } });
  expect(staff.ok()).toBe(true);
  const options = { headers: { Authorization: "Bearer " + (await staff.json()).data.accessToken } };
  const path = "/api/v1/products/" + id;
  const list = await page.request.get("/api/v1/products", options);
  const item = await page.request.get(path, options);
  expect(list.ok() && item.ok()).toBe(true);
  for (const row of [(await item.json()).data, (await list.json()).data.find((p: { id: string }) => p.id === id)]) {
    expect(row).toMatchObject({ price: 90000, currentStock: 5 });
    for (const key of ["stockValue", "unitCost", "unitCostCurrencyCode"]) expect(row).not.toHaveProperty(key);
  }
  expect((await page.request.get(path + "/stock-card", options)).status()).toBe(403);
  expect((await page.request.get(path + "/stock-requests/" + randomUUID(), options)).status()).toBe(403);
  const count = await page.request.post(path + "/stock-count", { ...options, data: {
    requestId: randomUUID(), expectedStock: 5, actualStock: 1, reason: "Uji hak akses",
  } });
  expect(count.status()).toBe(403);
});
