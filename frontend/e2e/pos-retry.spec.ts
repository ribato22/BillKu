import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

async function shop(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const res = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Warung Uji", email: randomUUID() + "@example.test", password: "Register-Test-26",
  } });
  expect(res.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await res.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const reply = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", data, headers });
    expect(reply.ok(), path).toBe(true);
    return (await reply.json()).data;
  }
  await api("pos/sessions/open", { openingCash: 10000 });
  const product = await api("products", { name: "Tisu", price: 5000, unitCost: 2000, trackStock: true, currentStock: 3 });
  await page.goto("/dashboard/pos");
  await page.getByRole("button", { name: "Tambah Tisu", exact: true }).click();
  return { api, product };
}

test("a missing register sale retries only on request and preserves another tab's cart", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const { api, product } = await shop(page, baseURL!);
  const other = await context.newPage();
  await other.goto("/dashboard/pos");
  await other.getByRole("button", { name: "Tambah Tisu", exact: true }).click();
  await other.getByLabel("Diskon transaksi").fill("1000");
  const requests: string[] = [];
  await page.route("**/pos/sessions/*/transactions", async route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().postData()!);
    if (requests.length === 1) return route.abort("failed");
    return route.continue();
  });
  await page.getByRole("button", { name: "Transfer", exact: true }).click();
  await page.getByRole("button", { name: /^Bayar / }).click();
  await expect(page.getByRole("button", { name: "Periksa status" })).toBeVisible();
  await page.reload();
  const retry = page.getByRole("button", { name: "Simpan ulang" });
  await expect(retry).toBeVisible();
  expect(requests).toHaveLength(1);
  expect((await api("products/" + product.id)).currentStock).toBe(3);
  await retry.click();
  await expect(page.getByRole("heading", { name: "Struk kasir" })).toBeVisible();
  await expect(other.getByLabel("Diskon transaksi")).toHaveValue("1000");
  await expect(other.getByRole("button", { name: "Tutup sif", exact: true })).toBeDisabled();
  await expect(other.getByRole("heading", { name: "Struk kasir" })).toHaveCount(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 1, expectedCash: 10000, byMethod: { transfer: 5000 } });
  expect((await api("products/" + product.id)).currentStock).toBe(2);
});

test("full discount on a phone keeps stock and cost but takes no payment or tax", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  const { api, product } = await shop(page, baseURL!);
  await page.getByRole("button", { name: /Keranjang/ }).click();
  await page.getByLabel("Pajak (%)").fill("10");
  await page.getByLabel("Diskon transaksi").fill("5001");
  await expect(page.getByRole("button", { name: /^Bayar/ })).toBeDisabled();
  await page.getByLabel("Diskon transaksi").fill("5000");
  await expect(page.getByLabel("Uang diterima")).toHaveCount(0);
  await page.getByRole("button", { name: "Simpan tanpa pembayaran" }).click();
  await expect(page.getByRole("heading", { name: "Struk kasir" })).toBeVisible();
  expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 1, totalSales: 0, expectedCash: 10000,
    transactions: [{ total: 0, discount: 5000, taxAmount: 0, cashReceived: null }] });
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  expect(await api("reports/profit-loss")).toMatchObject({ posRevenue: 0, posCostOfGoodsSold: 2000, freeGoodsCost: 2000 });
});
