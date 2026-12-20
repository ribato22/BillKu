import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

test("free goods can only be returned after delivery and never generate cash or credit", async ({ page, browser, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Return-BillKu-test", businessName: "Kedai Contoh",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { headers, data, method });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("customers", { name: "Pembeli Contoh" });
  const product = await api("products", {
    name: "Teh", price: 10000, unitCost: 6000, unit: "pak", currentStock: 8, trackStock: true,
  });
  const invoice = await api("invoices", {
    customerId: customer.id, issueDate: "2026-01-01", dueDate: "2026-01-31", discountType: "percent", discountValue: 100,
    items: [{ productId: product.id, description: product.name, qty: 5, unitPrice: 10000 }],
  });
  const path = "invoices/" + invoice.id;
  await api(path + "/status", { status: "paid" }, "PATCH");
  async function verify(stock: number, cost: number) {
    expect((await api("products/" + product.id)).currentStock).toBe(stock);
    expect(await api(path)).toMatchObject({
      status: "paid", total: 0, remaining: 0, payments: [], creditNotes: [], totalPaid: 0, totalCredited: 0,
    });
    expect(await api("reports/profit-loss?currencyCode=IDR")).toMatchObject({
      revenue: 0, customerRefunds: 0, returns: 0, freeGoodsCost: cost, costOfGoodsSold: cost, netProfit: -cost || 0,
    });
  }
  const region = page.getByRole("region", { name: "Retur penjualan" });
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const create = region.getByRole("button", { name: "Catat retur" });
  const noRefund = "Tidak ada pengembalian dana atau nota kredit.";
  const evidence = () => api(path + "/returns");
  async function reviewAndSave(label: string, effect?: string) {
    await action("Pratinjau retur").click();
    await expect(dialog).toContainText(noRefund);
    if (effect) await expect(dialog).toContainText(effect);
    await expect(dialog.getByRole("combobox")).toHaveCount(0);
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog).not.toContainText("Nilai retur mengurangi sisa tagihan");
    await expect(action(label)).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await action(label).click();
    await expect(dialog).toBeHidden();
  }
  await page.goto("/dashboard/" + path);
  await expect(region).toContainText("Belum ada barang yang bisa diretur");
  await expect(create).toHaveCount(0);
  await verify(8, 0);

  const invoiceItemId = (await api(path)).items[0].id;
  const note = await api("delivery-notes", { invoiceId: invoice.id, recipient: customer.name, deliveryDate: "2026-01-10",
    items: [{ invoiceItemId, description: product.name, qty: 3, unit: "pak" }] });
  await api("delivery-notes/" + note.id + "/confirm", {});
  await verify(5, 18000);
  await page.reload();
  await create.click();
  const qty = dialog.getByLabel("Jumlah retur");
  const restock = dialog.getByRole("checkbox", { name: /Kembalikan ke stok/ });
  await dialog.getByLabel("Alasan retur").fill("Kemasan utuh");
  await qty.fill("4");
  await expect(action("Pratinjau retur")).toBeDisabled();
  await qty.fill("2");
  await restock.check();
  await reviewAndSave("Simpan retur");
  await expect(region.getByRole("article")).toContainText(noRefund);
  const original = await evidence();
  expect(original).toMatchObject({
    freeInvoice: true, items: [{ availableQty: 1 }], history: [{ total: 0, refundAmount: 0, creditAmount: 0 }],
  });
  await verify(7, 6000);

  const guest = await browser.newPage({ baseURL, viewport: { width: 360, height: 740 } });
  try {
    await guest.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    await guest.goto("/retur/" + original.history[0].publicId);
    await expect(guest.getByRole("heading", { name: "Bukti retur" })).toBeVisible();
    await expect(guest.getByText(noRefund, { exact: true })).toBeVisible();
    await expect(guest.getByText("Jumlah 2")).toBeVisible();
    await expect(guest.getByText("Kemasan utuh")).toHaveCount(0);
    await expect(guest.getByText("Dana dikembalikan")).toHaveCount(0);

    await region.getByRole("button", { name: "Koreksi retur" }).click();
    await expect(qty).toHaveValue("2");
    await restock.uncheck();
    await dialog.getByLabel("Alasan perubahan").fill("Kemasan ternyata rusak");
    await reviewAndSave("Simpan koreksi", "Perubahan stok Teh · -2");
    await expect(region).toContainText("Retur dikoreksi");
    await verify(5, 18000);
    const corrected = await evidence();
    expect(corrected.history[0]).toMatchObject({ status: "active", items: [{ qty: 2, restock: false }] });
    await guest.reload();
    await expect(guest.getByRole("heading", { name: "Bukti retur dikoreksi" })).toBeVisible();
    await expect(guest.getByText(noRefund, { exact: true })).toBeVisible();

    await region.getByRole("button", { name: "Batalkan retur" }).click();
    await dialog.getByLabel("Alasan perubahan").fill("Pelanggan mengambil barang kembali");
    await reviewAndSave("Ya, batalkan retur", "Stok tidak berubah");
    await expect(region).toContainText("Retur dibatalkan");
    await verify(5, 18000);
    expect((await evidence()).items[0].availableQty).toBe(3);
    await guest.goto("/retur/" + corrected.history[0].publicId);
    await expect(guest.getByRole("heading", { name: "Bukti retur dibatalkan" })).toBeVisible();
    await expect(guest.getByText(noRefund, { exact: true })).toBeVisible();
    await expect(guest.getByText("Kemasan ternyata rusak")).toHaveCount(0);
  } finally { await guest.close(); }
});
