import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

test("owner corrects a full return, recovers a lost response, then cancels the corrected return once", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Tes-Kasir-26", businessName: "Toko Melati",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const product = await api("products", { name: "Teh", price: 10000, unitCost: 4000, trackStock: true, currentStock: 5 });
  const shift = await api("pos/sessions/open", { openingCash: 100000 });
  const sale = await api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "cash", cashReceived: 33000, taxPercent: 10,
    items: [{ productId: product.id, productName: "Teh", qty: 3, unitPrice: 10000 }],
  });
  const path = "pos/transactions/" + sale.id + "/adjustments";
  const initial = { mode: "return", paymentMethod: "cash", items: [{ id: sale.items[0].id, qty: 3, restock: true }] };
  const { reviewVersion } = await api(path + "/preview", initial);
  await api(path, { ...initial, reviewVersion, requestId: randomUUID(), reason: "Tiga kotak" });
  expect((await api("products/" + product.id)).currentStock).toBe(5);

  await page.goto("/dashboard/pos");
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: "Riwayat", exact: true }).click();
  await dialog.getByRole("button", { name: new RegExp(sale.receiptNumber) }).click();
  await button("Kelola struk").click();
  await button("Koreksi retur").click();
  const qty = dialog.getByLabel("Jumlah retur Teh");
  await expect(qty).toHaveValue("3");
  await expect(button("Tinjau perubahan")).toBeDisabled();
  await qty.fill("4");
  await expect(button("Tinjau perubahan")).toBeDisabled();
  await qty.fill("1");
  await dialog.getByLabel("Kondisi Teh").selectOption("damaged");
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("33.000");
  await expect(dialog).toContainText("11.000");
  await expect(dialog).toContainText("Rusak");
  await expect(button("Simpan koreksi retur")).toBeDisabled();
  await dialog.getByLabel("Alasan internal").fill("Hanya satu kotak rusak");
  const route = "**/" + path;
  let submissions = 0;
  await page.route(route, async handler => {
    if (handler.request().method() !== "POST") return handler.continue();
    submissions++;
    expect((await handler.fetch()).ok()).toBe(true);
    await handler.abort("failed");
  });
  await button("Simpan koreksi retur").click();
  await expect(button("Periksa status")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: /Periksa perubahan/ }).click();
  await button("Periksa status").click();
  await expect(dialog.getByRole("list")).toContainText("Hanya satu kotak rusak");
  expect(submissions).toBe(1);
  await page.unroute(route);
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  expect(await api("pos/sessions/active")).toMatchObject({ refundCash: 11000, expectedCash: 122000 });
  await button("Batalkan retur").click();
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("11.000");
  await expect(button("Ya, batalkan retur")).toBeDisabled();
  await dialog.getByLabel("Alasan internal").fill("Pembeli menyimpan barang");
  await button("Ya, batalkan retur").click();
  await expect(dialog.getByRole("list")).toContainText("Pembeli menyimpan barang");
  await expect(button("Batalkan retur")).toHaveCount(0);
  await expect(button("Retur barang")).toBeVisible();
  expect((await api("products/" + product.id)).currentStock).toBe(2);
  expect(await api("pos/sessions/active")).toMatchObject({ refundCash: 0, expectedCash: 133000 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await button("Lihat struk").click();
  await expect(dialog.locator("article")).not.toContainText("Refund");
  await expect(dialog).not.toContainText("Pembeli menyimpan barang");
});
