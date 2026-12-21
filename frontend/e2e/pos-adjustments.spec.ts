import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 740 } });

async function setup(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Kedai Pagi", password: "Tes-Kasir-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const product = await api("products", { name: "Teh", price: 10000, unitCost: 4000, trackStock: true, currentStock: 5 });
  const shift = await api("pos/sessions/open", { openingCash: 0 });
  const sale = await api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "cash", cashReceived: 22000, taxPercent: 10,
    items: [{ productId: product.id, productName: product.name, qty: 2, unitPrice: 10000 }],
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  async function openReceipt() {
    await page.goto("/dashboard/pos");
    await button("Riwayat").click();
    await page.getByLabel("Cari nomor struk").fill(sale.receiptNumber);
    await page.getByRole("button", { name: new RegExp(sale.receiptNumber) }).click();
    await button("Kelola struk").click();
  }
  return { api, product, shift, sale, button, openReceipt };
}

test("correcting tender and price keeps stock, void restores it and blocks reuse", async ({ page, baseURL }) => {
  const { api, product, button, openReceipt } = await setup(page, baseURL!);
  await openReceipt();
  await button("Koreksi").click();
  await page.getByLabel("Metode pembayaran").selectOption("qris");
  await page.getByLabel("Harga satuan Teh").fill("15000");
  await button("Tinjau perubahan").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("33.000");
  await expect(dialog).toContainText("10.000");
  await expect(dialog).toContainText("15.000");
  await expect(button("Simpan koreksi")).toBeDisabled();
  await page.getByLabel("Alasan internal").fill("Salah input");
  await button("Simpan koreksi").click();
  await expect(dialog.getByRole("list")).toContainText("Salah input");
  expect(await api("pos/sessions/active")).toMatchObject({ totalSales: 33000, expectedCash: 0 });
  expect((await api("products/" + product.id)).currentStock).toBe(3);
  await button("Batalkan transaksi").click();
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Struk ganda");
  await button("Ya, batalkan transaksi").click();
  await expect(dialog.getByRole("list")).toContainText("Struk ganda");
  await expect(button("Koreksi")).toHaveCount(0);
  expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 0, totalSales: 0, voidCount: 1 });
  expect((await api("products/" + product.id)).currentStock).toBe(5);
});

test("account-only and tender-only corrections show their changes privately without affecting net cash", async ({ page, baseURL }) => {
  const { api, button, openReceipt } = await setup(page, baseURL!);
  const account = await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Laci Utama", kind: "cash", currencyCode: "IDR",
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10), amount: 0,
  });
  await openReceipt();
  const dialog = page.getByRole("dialog");
  await button("Koreksi").click();
  await dialog.getByLabel("Rekening penerima").selectOption(account.id);
  await button("Tinjau perubahan").click();
  await expect(dialog.locator("dd").filter({ hasText: "Laci Utama" })).toContainText("Belum ditentukan");
  await page.getByLabel("Alasan internal").fill("Pilih laci");
  await button("Simpan koreksi").click();
  await expect(dialog.getByRole("list")).toContainText("Laci Utama");
  await button("Koreksi").click();
  await dialog.getByLabel("Uang diterima").fill("30000");
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("30.000");
  await expect(dialog).toContainText("8.000");
  await page.getByLabel("Alasan internal").fill("Cek uang masuk");
  await button("Simpan koreksi").click();
  await expect(dialog.getByRole("list")).toContainText("30.000");
  await expect(dialog.getByRole("list")).toContainText("8.000");
  expect(await api("pos/sessions/active")).toMatchObject({ totalSales: 22000, expectedCash: 22000 });
  await button("Lihat struk").click();
  await expect(dialog.locator("article")).toContainText("8.000");
  await expect(dialog).not.toContainText("Laci Utama");
  await expect(dialog).not.toContainText("Cek uang masuk");
});

test("return across shifts recovers a lost reply, restores one saleable item and leaves a damaged item out", async ({ page, baseURL }) => {
  const { api, product, shift, sale, button, openReceipt } = await setup(page, baseURL!);
  const active = await api("pos/sessions/active");
  await api("pos/sessions/" + shift.id + "/close", { expectedTotalTx: 1, expectedVersion: active.shiftVersion, closingCash: 22000 });
  await api("pos/sessions/open", { openingCash: 50000 });
  await openReceipt();
  const route = "**/pos/transactions/" + sale.id + "/adjustments";
  let submissions = 0;
  await page.route(route, async handler => {
    if (handler.request().method() !== "POST") return handler.continue();
    submissions++;
    const result = await handler.fetch();
    expect(result.ok()).toBe(true);
    await handler.abort("failed");
  });
  await button("Retur barang").click();
  await page.getByLabel("Jumlah retur Teh").fill("1");
  await button("Tinjau perubahan").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("11.000");
  await page.getByLabel("Alasan internal").fill("Satu bungkus dikembalikan");
  await button("Catat retur dan refund").click();
  await expect(button("Periksa status")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: /Periksa perubahan/ }).click();
  await button("Periksa status").click();
  await expect(dialog.getByRole("list")).toContainText("Satu bungkus dikembalikan");
  expect(submissions).toBe(1);
  await page.unroute(route);
  await expect(button("Batalkan transaksi")).toHaveCount(0);
  expect((await api("products/" + product.id)).currentStock).toBe(4);
  expect(await api("pos/sessions/active")).toMatchObject({ refundCash: 11000, expectedCash: 39000 });
  await button("Retur barang").click();
  await page.getByLabel("Jumlah retur Teh").fill("2");
  await expect(button("Tinjau perubahan")).toBeDisabled();
  await page.getByLabel("Jumlah retur Teh").fill("1");
  await page.getByLabel("Kondisi Teh").selectOption("damaged");
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Kemasan bocor");
  await button("Catat retur dan refund").click();
  await expect(dialog.getByRole("list")).toContainText("Kemasan bocor");
  await expect(button("Retur barang")).toHaveCount(0);
  expect((await api("products/" + product.id)).currentStock).toBe(4);
  expect(await api("pos/sessions/active")).toMatchObject({ refundCash: 22000, expectedCash: 28000 });
  await button("Lihat struk").click();
  await expect(dialog.locator("article")).toContainText("Refund");
  await expect(dialog).not.toContainText("Kemasan bocor");
  await expect(dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
});

test("stale receipt cannot overwrite a correction and retrying an unsent full return reuses its request", async ({ page, baseURL }) => {
  const { api, product, sale, button, openReceipt } = await setup(page, baseURL!);
  const path = "pos/transactions/" + sale.id + "/adjustments";
  await openReceipt();
  await button("Koreksi").click();
  await page.getByLabel("Metode pembayaran").selectOption("transfer");
  const correction = { mode: "correct", paymentMethod: "qris" };
  const { reviewVersion } = await api(path + "/preview", correction);
  await api(path, { ...correction, reviewVersion, requestId: randomUUID(), reason: "Pembayaran QRIS dikonfirmasi" });
  await button("Tinjau perubahan").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(/berubah/);
  await expect(button("Simpan koreksi")).toHaveCount(0);

  await openReceipt();
  const requests: string[] = [];
  await page.route("**/" + path, async route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().postData()!);
    if (requests.length === 1) return route.abort("failed");
    await route.continue();
  });
  await button("Retur barang").click();
  await button("Retur semua").click();
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Seluruh barang kembali");
  await button("Catat retur dan refund").click();
  await button("Periksa status").click();
  await button("Simpan ulang").click();
  await expect(page.getByRole("dialog").getByRole("list")).toContainText("Seluruh barang kembali");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  expect((await api("products/" + product.id)).currentStock).toBe(5);
  expect(await api("pos/sessions/active")).toMatchObject({ refundCash: 0, expectedCash: 0 });
});
