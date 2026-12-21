import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

async function setup(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Kedai Tirta", password: "Tes-Checkout-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const product = await api("products", { name: "Teh Melati", price: 20000, unitCost: 8000, trackStock: true, currentStock: 3 });
  return { api, product };
}

test("mobile cashier recovers one ticket and stock movement after losing the reply, then balances the drawer", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const { api, product } = await setup(page, baseURL!);
  await page.goto("/dashboard/pos");
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  await page.getByLabel("Uang awal").fill("50000");
  await button("Buka sif").click();
  await button("Tambah Teh Melati").first().click();
  await button(/Keranjang/).last().click();
  await page.getByLabel("Uang diterima").fill("30000");
  await expect(page.getByText(/Kembalian/).first()).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true);
  let attempts = 0;
  await page.route("**/pos/sessions/*/transactions", async route => {
    if (route.request().method() !== "POST") return route.continue();
    attempts++;
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await route.abort("failed");
  });
  await button(/^Bayar/).last().click();
  await expect(button(/Periksa status/)).toBeVisible();
  await page.goto("/dashboard");
  const pending = page.locator("#transaction-review");
  await expect(pending).toContainText("Penjualan kasir");
  await pending.getByRole("button", { name: "Periksa semua" }).click();
  await pending.getByRole("link", { name: /Penjualan kasir/ }).click();
  await expect(page.getByRole("heading", { name: "Struk kasir" })).toBeVisible();
  await expect(page.getByRole("dialog").last()).toContainText("10.000");
  expect(attempts).toBe(1);
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 1, totalSales: 20000, expectedCash: 70000 });
  await button("Selesai").click();
  await button("Tutup sif").click();
  await page.getByLabel("Uang akhir").fill("69000");
  await expect(button("Konfirmasi tutup sif")).toBeDisabled();
  await page.getByLabel("Alasan selisih akhir").fill("Uang kecil kurang");
  await button("Konfirmasi tutup sif").click();
  await expect(page.getByText(/1\.000/).first()).toBeVisible();
  expect((await api("pos/sessions"))[0]).toMatchObject({ closingCash: 69000, totalSales: 20000, totalTx: 1 });
});

test("desktop cashier opens from Sales and posts discounted manual QRIS with tax without changing cash in drawer", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1366, height: 850 });
  const { api } = await setup(page, baseURL!);
  await api("pos/sessions/open", { openingCash: 50000 });
  await page.goto("/dashboard");
  await page.getByRole("button", { name: /Penjualan/ }).first().click();
  await page.getByRole("link", { name: "Kasir", exact: true }).first().click();
  await page.getByLabel("Cari produk atau barcode").fill("Teh");
  await page.getByRole("button", { name: "Tambah Teh Melati" }).first().click();
  await page.getByLabel("Diskon transaksi").fill("5000");
  await page.getByLabel("Pajak (%)").fill("10");
  await page.getByText(/QRIS/).first().click();
  await page.getByRole("button", { name: /^Bayar/ }).last().click();
  await expect(page.getByRole("heading", { name: "Struk kasir" })).toBeVisible();
  expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 1, totalSales: 16500, expectedCash: 50000,
    transactions: [{ discount: 5000, taxAmount: 1500, paymentMethod: "qris" }] });
});
