import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 740 } });

async function setup(page: Page, baseURL: string, linked: boolean) {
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
  const product = await api("products", { name: "Teh", price: 50000, unitCost: 15000, trackStock: true, currentStock: 5 });
  const shift = await api("pos/sessions/open", { openingCash: 0 });
  const sale = await api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "cash", cashReceived: 150000,
    items: [{ productId: product.id, productName: product.name, qty: 3, unitPrice: 50000 }],
  });
  const active = () => api("pos/sessions/active");
  await api("pos/sessions/" + shift.id + "/close", {
    expectedTotalTx: 1, expectedVersion: (await active()).shiftVersion, closingCash: 150000,
  });
  const account = (account: string, amount: number) => api("reports/opening-balances", {
    requestId: randomUUID(), account, kind: "cash", currencyCode: "IDR", amount,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  const safe = linked && await account("Brankas", 200000);
  const drawer = linked && await account("Laci", 50000);
  const current = await api("pos/sessions/open", { openingCash: 50000, drawerAccountId: drawer?.id });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  await page.goto("/dashboard/pos");
  await button("Riwayat").click();
  await page.getByLabel("Cari nomor struk").fill(sale.receiptNumber);
  await page.getByRole("button", { name: new RegExp(sale.receiptNumber) }).click();
  await button("Kelola struk").click();
  await button("Retur barang").click();
  await button("Retur semua").click();
  await button("Tinjau perubahan").click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("Tunai kurang");
  for (const amount of ["100.000", "150.000", "50.000"]) await expect(alert).toContainText(amount);
  await expect(button("Catat retur dan refund")).toHaveCount(0);
  expect(await active()).toMatchObject({ expectedCash: 50000, refundCash: 0 });
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  await expect(dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  return { api, product, button, active, safe, dialog, current, sale };
}

test("a linked drawer can receive cash before reviewing a cross-shift refund without paying twice", async ({ page, baseURL }) => {
  const { api, product, button, active, safe, dialog, current } = await setup(page, baseURL!, true);
  const path = "pos/sessions/" + current.id + "/drawer";
  expect(await api(path)).toEqual([]);
  await button("Kelola uang laci").click();
  const cash = page.getByRole("dialog", { name: "Kelola uang laci" });
  await cash.getByLabel("Rekening asal").selectOption(safe.id);
  await cash.getByLabel("Nominal").fill("100000");
  await cash.getByLabel("Alasan").fill("Tambah uang refund");
  await button("Tinjau pergerakan").click();
  await button("Simpan pergerakan").click();
  await expect(cash.getByRole("list")).toContainText("Tambah uang refund");
  await cash.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByLabel("Jumlah retur Teh")).toHaveValue("3");
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Barang dikembalikan");
  await button("Catat retur dan refund").click();
  await expect(dialog.getByRole("list")).toContainText("Barang dikembalikan");
  expect(await active()).toMatchObject({ refundCash: 150000, expectedCash: 0 });
  expect((await api("products/" + product.id)).currentStock).toBe(5);
  expect(await api(path)).toHaveLength(1);
});

test("a movement after preview forces a fresh refund review instead of overdrawing the drawer", async ({ page, baseURL }) => {
  const { api, button, active, dialog, current, product, sale } = await setup(page, baseURL!, true);
  await page.getByLabel("Jumlah retur Teh").fill("1");
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Satu bungkus");
  await api("pos/sessions/" + current.id + "/drawer", {
    kind: "expense", amount: 10000, requestId: randomUUID(), expectedVersion: (await active()).shiftVersion, reason: "Ongkir",
  });
  await button("Catat retur dan refund").click();
  await expect(dialog.getByRole("alert")).toContainText("Tunai kurang");
  await expect(dialog.getByRole("alert")).toContainText("10.000");
  await expect(button("Catat retur dan refund")).toHaveCount(0);
  expect(await active()).toMatchObject({ refundCash: 0, expectedCash: 40000 });
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  expect((await api("pos/transactions/" + sale.id + "/adjustments")).latestReturn).toBeNull();
});

test("another refund method is explicit and leaves an unlinked drawer untouched", async ({ page, baseURL }) => {
  const { api, button, active, dialog, sale } = await setup(page, baseURL!, false);
  await expect(button("Kelola uang laci")).toHaveCount(0);
  await button("Ganti metode refund").click();
  await expect(page.getByLabel("Metode refund")).toBeFocused();
  await page.getByLabel("Metode refund").selectOption("transfer");
  await expect(dialog.getByText(/Tunai kurang/)).toHaveCount(0);
  await button("Tinjau perubahan").click();
  await page.getByLabel("Alasan internal").fill("Transfer sudah dikirim");
  await button("Catat retur dan refund").click();
  await expect(dialog.getByRole("list")).toContainText("Transfer sudah dikirim");
  expect(await active()).toMatchObject({ refundCash: 0, expectedCash: 50000 });
  expect((await api("pos/transactions/" + sale.id + "/adjustments")).latestReturn).toMatchObject({
    paymentMethod: "transfer", total: 150000,
  });
});
