import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

async function cashier(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Gerai Tirta", password: "Laporan-Kasir-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const session = await api("pos/sessions/open", { cashierName: "Kasir", openingCash: 25000 });
  return { api, sale: "pos/sessions/" + session.id + "/transactions" };
}

test("cashier receipt appears once in Overview, cash, profit and ledger after retry", async ({ page, baseURL }) => {
  const { api, sale } = await cashier(page, baseURL!);
  const product = await api("products", { name: "Paket teh", price: 100000, unitCost: 60000, trackStock: true, currentStock: 2 });
  const input = { requestId: randomUUID(), paymentMethod: "cash", cashReceived: 150000,
    items: [{ productName: product.name, productId: product.id, qty: 1, unitPrice: 100000 }] };
  const ticket = await api(sale, input);
  expect(await api(sale, input)).toEqual(ticket);
  expect((await api("products/" + product.id)).currentStock).toBe(1);
  await page.goto("/dashboard");
  await expect(page.getByText(/Dari kasir.*100\.000/)).toBeVisible({ timeout: 7000 });
  await expect(page.locator("#empty-ledger")).toHaveCount(0);
  await expect(page.locator("#revenue-trend")).toBeVisible();
  await page.goto("/dashboard/reports/profit-loss");
  await expect(page.getByRole("region", { name: "Laba Kotor", exact: true })).toContainText("40.000");
  const pos = page.getByRole("region", { name: "Penjualan kasir" });
  for (const value of ["1 struk", "100.000", "60.000"]) await expect(pos).toContainText(value);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto("/dashboard/reports/balance-sheet");
  await expect(page.getByText(/Kas mencakup .*penjualan kasir/)).toBeVisible();
  await expect(page.getByText(/kasir .*belum termasuk/i)).toHaveCount(0);
  await expect(page.getByText(/Dari kasir.*100\.000/)).toBeVisible();
  const sheet = await api("reports/balance-sheet");
  expect(sheet.assets).toMatchObject({ cash: 100000, receivables: 0, inventory: 60000 });
  const book = await api("reports/opening-balances?currencyCode=IDR");
  expect(book.unassigned.entries).toMatchObject([{ label: ticket.receiptNumber, amount: 100000 }]);
  expect(book.difference).toBe(0);
  expect((await api("reports/general-ledger")).summary.transactionCount).toBe(1);
});

test("unpriced POS items flag provisional profit without inventing a missing invoice", async ({ page, baseURL }) => {
  const { api, sale } = await cashier(page, baseURL!);
  await api(sale, { requestId: randomUUID(), paymentMethod: "cash", taxPercent: 10,
    items: [{ productName: "Racikan khusus", qty: 1, unitPrice: 100000 }] });
  await page.goto("/dashboard/reports/profit-loss");
  await expect(page.getByRole("region", { name: "Laba kotor sementara" })).toContainText("100.000");
  await expect(page.getByText(/HPP belum lengkap untuk 1 struk kasir/)).toBeVisible();
  await expect(page.getByText(/baris pada 0 faktur/)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Penjualan kasir" })).toContainText("10.000");
});

test("POS reports show net receipts, tax and costs after a partial return", async ({ page, baseURL }) => {
  const { api, sale } = await cashier(page, baseURL!);
  const product = await api("products", { name: "Teh", price: 50000, unitCost: 30000, trackStock: true, currentStock: 2 });
  const ticket = await api(sale, { requestId: randomUUID(), paymentMethod: "cash", cashReceived: 110000, taxPercent: 10,
    items: [{ productName: product.name, productId: product.id, qty: 2, unitPrice: 50000 }] });
  const path = "pos/transactions/" + ticket.id + "/adjustments";
  const input = { mode: "return", items: [{ id: ticket.items[0].id, qty: 1, restock: true }] };
  const { reviewVersion } = await api(path + "/preview", input);
  await api(path, { ...input, reviewVersion, requestId: randomUUID(), reason: "Salah varian" });
  await page.goto("/dashboard");
  await expect(page.getByText(/Dari kasir.*55\.000/)).toBeVisible({ timeout: 7000 });
  await page.goto("/dashboard/reports/profit-loss");
  const pos = page.getByRole("region", { name: "Penjualan kasir" });
  for (const value of ["1 struk", "1 retur", "50.000", "30.000", "55.000"]) await expect(pos).toContainText(value);
  await expect(page.getByRole("region", { name: "Laba Kotor", exact: true })).toContainText("20.000");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto("/dashboard/reports/balance-sheet");
  await expect(page.getByText(/Dari kasir setelah retur.*55\.000/)).toBeVisible();
  expect((await api("reports/balance-sheet")).assets).toMatchObject({ cash: 55000, inventory: 30000 });
  expect((await api("reports/general-ledger")).summary.balance).toBe(55000);
});

test("owner completes POS costs in profit, retries one lost response and can review its history", async ({ page, baseURL }) => {
  const { api, sale } = await cashier(page, baseURL!);
  const receipt = await api(sale, { requestId: randomUUID(), taxPercent: 10,
    items: [{ productName: "Racikan khusus", qty: 2, unitPrice: 50000 }] });
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Lengkapi HPP struk" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: new RegExp(receipt.receiptNumber) }).click();
  await dialog.getByLabel("HPP per unit · Racikan khusus").fill("30000");
  await dialog.getByLabel("Dasar perhitungan").fill("Bukti bahan baku 013");
  await dialog.getByRole("button", { name: "Tinjau perubahan" }).click();
  await expect(dialog).toContainText("60.000");
  await expect(dialog).toContainText("40.000");
  await page.route("**/pos/costs/" + receipt.id, async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await route.abort("failed");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Simpan HPP" }).click();
  await dialog.getByRole("button", { name: "Coba lagi" }).click();
  await expect(page.getByRole("region", { name: "Laba Kotor", exact: true })).toContainText("40.000");
  await expect(page.getByText(/HPP belum lengkap untuk/)).toHaveCount(0);
  await page.getByRole("button", { name: "Riwayat HPP struk" }).click();
  await dialog.getByRole("button", { name: new RegExp(receipt.receiptNumber) }).click();
  await expect(dialog.getByText("Bukti bahan baku 013", { exact: true })).toHaveCount(1);
  expect((await api("reports/balance-sheet")).assets.cash).toBe(110000);
  expect(await api(sale)).toEqual([receipt]);
});
