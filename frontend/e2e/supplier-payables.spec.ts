import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
});

async function shop(page: Page) {
  const signedIn = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Supplier-payments-test", businessName: "Toko Pembelian",
  } });
  expect(signedIn.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signedIn.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).data;
  }
  async function unpaid(vendorName: string, unitPrice: number) {
    const order = await api("POST", "purchase-orders", {
      requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "credit", vendorName,
      items: [{ description: "Label", qty: 1, unitPrice }],
    });
    return api("POST", "purchase-orders/" + order.id + "/receive", {
      requestId: randomUUID(), items: [{ itemId: order.items[0].id, qty: 1, expectedReceivedQty: 0, expectedStockProductId: null }],
    });
  }
  return { api, unpaid };
}

async function startOrder(page: Page, vendor: string, quantity: string, price: string) {
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: "Buat pesanan" }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await dialog.getByLabel("Nama pemasok").fill(vendor);
  await dialog.getByLabel("Tanggal pesanan").fill("2020-01-01");
  await dialog.getByRole("searchbox").fill("Kopi");
  await dialog.getByRole("button", { name: /Kopi/ }).click();
  await dialog.getByRole("spinbutton", { name: "Jumlah" }).fill(quantity);
  await dialog.getByLabel(/Harga beli/).fill(price);
  async function save() {
    const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/v1/purchase-orders"));
    await action("Simpan pesanan").click();
    const created = await response;
    expect(created.ok()).toBe(true);
    return (await created.json()).data;
  }
  return { dialog, action, save };
}

test("a mobile owner pays a supplier in installments with one entry after a lost response", async ({ page }) => {
  const { api, unpaid } = await shop(page);
  await unpaid("Sumber Kopi", 70000);
  await api("PATCH", "business", { defaultCurrencyCode: "USD" });
  await unpaid("Sumber Kopi", 1200);
  await unpaid("Pemasok Lain", 300);
  await api("POST", "products", { name: "Kopi", price: 1000, currentStock: 0, trackStock: true });
  const { dialog, action, save } = await startOrder(page, "Sumber Kopi", "5", "6,25");
  await expect(dialog.getByRole("radio", { name: "Tempo" })).toBeChecked();
  const due = dialog.getByLabel(/Jatuh tempo pembayaran/);
  await due.fill("2019-12-31");
  await expect(action("Simpan pesanan")).toBeDisabled();
  await due.fill("2020-01-02");
  const order = await save();
  await action("Terima barang").click();
  await dialog.getByLabel("Jumlah diterima kali ini").fill("4");
  await expect(dialog.getByRole("status")).toContainText(/Utang bertambah .*25,00/);
  await action("Simpan penerimaan").click();
  await expect(dialog).toContainText("4 dari 5 diterima");
  await expect(dialog).toContainText(/Terlambat .*2 Jan 2020/);
  await action("Tutup").click();

  await page.getByRole("button", { name: "Buka atau tutup menu" }).click();
  await dialog.getByRole("button", { name: "Laporan", exact: true }).click();
  await dialog.getByRole("link", { name: "Utang pemasok" }).click();
  await expect(page).toHaveURL(/\/dashboard\/payables$/);
  const usd = page.getByRole("region", { name: "USD" });
  const idr = page.getByRole("region", { name: "IDR" });
  await expect(idr).toContainText("70.000");
  await expect(usd).toContainText("40,00");
  await expect(usd.getByRole("heading", { name: "Sumber Kopi" })).toHaveCount(1);
  await expect(usd).toContainText("37,00");
  await expect(usd.getByRole("status")).toContainText(/25,00 sudah lewat jatuh tempo/);
  await expect(usd.getByText("Tanpa jatuh tempo")).toHaveCount(2);
  await usd.getByRole("button", { name: new RegExp(order.orderNumber) }).click();
  await action("Catat pembayaran").click();
  const amount = dialog.getByLabel("Nominal pembayaran (USD)");
  await amount.fill("25,01");
  await expect(dialog.getByRole("alert")).toContainText("melebihi sisa utang");
  await expect(action("Simpan pembayaran")).toBeDisabled();
  await amount.fill("9,25");
  await expect(dialog.getByRole("status")).toContainText("15,75");
  await dialog.getByLabel("Tanggal pembayaran (WIB)").fill("2019-12-31");
  await expect(action("Simpan pembayaran")).toBeDisabled();
  await dialog.getByLabel("Tanggal pembayaran (WIB)").fill("2020-01-04");
  await dialog.getByLabel("Catatan (opsional)").fill("Cicilan pertama");
  await expect(action("Simpan pembayaran")).toBeInViewport({ ratio: 1 });
  const endpoint = "**/api/v1/purchase-orders/" + order.id + "/payments";
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan pembayaran").click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  const replay = page.waitForRequest(endpoint);
  await action("Periksa penyimpanan").click();
  expect((await replay).postDataJSON()).toEqual(original);
  await expect(dialog.getByText("Cicilan pertama")).toHaveCount(1);
  await expect(dialog).toContainText("4 Jan 2020");
  await expect(dialog).toContainText("15,75");
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("0");
  await dialog.getByLabel("Alasan koreksi").fill("Tidak bisa dibatalkan");
  await expect(dialog.getByRole("alert")).toContainText("lebih kecil dari pembayaran");
  await expect(action("Simpan koreksi")).toBeDisabled();
  await action("Kembali").click();
  await action("Catat pembayaran").click();
  await action("Isi sisa utang").click();
  await expect(amount).toHaveValue("15.75");
  await action("Simpan pembayaran").click();
  await expect(dialog.getByText("Pembayaran pemasok", { exact: true })).toHaveCount(2);
  await expect(action("Catat pembayaran")).toHaveCount(0);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await action("Tutup").click();
  await expect(usd).toContainText("15,00");
  await expect(usd.getByRole("status")).toHaveCount(0);
  await expect(idr).toContainText("70.000");
  const stored = await api("GET", "purchase-orders/" + order.id);
  expect(stored).toMatchObject({ receivedAmount: 2500, paidAmount: 2500, remainingAmount: 0 });
  expect(stored.payments).toHaveLength(2);
});

test("cash deliveries and corrections update payments automatically and legacy receipts stay separate", async ({ page }) => {
  const { api } = await shop(page);
  await api("POST", "products", { name: "Kopi Tunai", price: 20000, currentStock: 1, unitCost: 9000, trackStock: true });
  const { dialog, action, save } = await startOrder(page, "Kedai", "2", "12000");
  await dialog.getByLabel(/Jatuh tempo pembayaran/).fill("2020-01-02");
  await dialog.getByRole("radio", { name: "Tunai" }).check();
  await expect(dialog.getByLabel(/Jatuh tempo pembayaran/)).toHaveCount(0);
  const order = await save();
  expect(order).toMatchObject({ paymentTerms: "cash", dueDate: null });
  await action("Terima barang").click();
  await action("Isi semua sisa").click();
  await expect(dialog.getByRole("status")).toContainText(/24.000 .*tunai/);
  await expect(dialog).toContainText(/rata-rata setelah penerimaan .*11\.000/);
  await action("Simpan penerimaan").click();
  await expect(dialog).toContainText("Tunai saat diterima");
  await expect(action("Catat pembayaran")).toHaveCount(0);
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("1");
  await dialog.getByLabel("Alasan koreksi").fill("Kemasan rusak");
  await expect(dialog.getByRole("status")).toContainText(/Pembayaran tunai berkurang .*12\.000/);
  await action("Simpan koreksi").click();
  await expect(dialog).toContainText("Koreksi tunai");
  await expect(action("Koreksi cicilan")).toHaveCount(0);
  await action("Tutup").click();
  const path = "purchase-orders/" + order.id;
  const stored = await api("GET", path);
  expect(stored).toMatchObject({ receivedAmount: 12000, paidAmount: 12000, remainingAmount: 0 });
  expect(stored.payments).toEqual(expect.arrayContaining([
    expect.objectContaining({ amount: 24000 }), expect.objectContaining({ amount: -12000 }),
  ]));
  // Simulate the shape of an upgraded order without treating older receipts as payable.
  await page.route("**/api/v1/" + path, route => route.fulfill({ json: { data: {
    ...stored, paymentTerms: "credit", hasLegacyReceipts: true, receivedAmount: 0, paidAmount: 0,
    payments: [], history: [{ ...stored.history[0], billable: false }],
  } } }));
  await page.getByRole("button", { name: /Kedai/ }).click();
  await expect(dialog).toContainText("dikecualikan dari perhitungan utang");
  await expect(action("Catat pembayaran")).toHaveCount(0);
  await action("Tutup").click();
  await page.getByRole("link", { name: "Utang pemasok" }).click();
  await expect(page.getByRole("heading", { name: /Tidak ada utang pemasok/ })).toBeVisible();
});

test("a settled supplier installment can be corrected once after a lost response, then cancelled with an audit trail", async ({ page }) => {
  const { api, unpaid } = await shop(page);
  await api("PATCH", "business", { defaultCurrencyCode: "USD" });
  const order = await unpaid("Kebun Asri", 1250);
  const path = "purchase-orders/" + order.id;
  const settled = await api("POST", path + "/payments", { requestId: randomUUID(), date: "2020-01-31",
    note: "Transfer asli", amount: 1250, expectedRemainingAmount: 1250 });
  const paymentId = settled.payments[0].id;
  const corrections = path + "/payments/" + paymentId + "/corrections";
  const endpoint = "**/api/v1/" + corrections;
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Kebun Asri/ }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const balance = dialog.locator("dl > div").filter({ hasText: "Sisa utang" }).locator("dd");
  await expect(balance).toContainText(/US\$\s?0,00/);
  await action("Koreksi cicilan").click();
  const amount = dialog.getByLabel("Nominal yang benar (USD)");
  const day = dialog.getByLabel("Tanggal koreksi (WIB)");
  const reason = dialog.getByLabel("Alasan koreksi");
  const save = action("Simpan koreksi");
  await amount.fill("12,51");
  await expect(dialog.getByRole("alert")).toContainText("12,50");
  await amount.fill("12,50");
  await expect(dialog.getByRole("alert")).toContainText("masih sama");
  await amount.fill("0");
  await expect(save).toBeDisabled();
  await amount.fill("8,25");
  await expect(dialog.getByRole("status")).toContainText("4,25");
  await day.fill("2020-01-30");
  await expect(dialog.getByRole("alert")).toContainText("31 Jan 2020");
  await day.fill("2020-02-01");
  await reason.fill("   ");
  await expect(save).toBeDisabled();
  await reason.fill("Salah nominal transfer");
  await expect(save).toBeInViewport({ ratio: 1 });
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  const retry = page.waitForRequest(endpoint);
  await action("Periksa penyimpanan").click();
  expect((await retry).postDataJSON()).toEqual(original);
  await expect(balance).toContainText("4,25");
  await expect(dialog.getByText("Salah nominal transfer")).toHaveCount(1);
  await expect(dialog).toContainText(/Revisi 1 dari .*12,50 menjadi .*8,25/);
  await expect(dialog).toContainText("1 Feb 2020");
  await expect(dialog).toContainText("Transfer asli");
  await expect(action("Koreksi cicilan")).toHaveCount(1);

  // Another browser updates the installment while this dialog is still open.
  await action("Koreksi cicilan").click();
  await amount.fill("10");
  await reason.fill("Ubah dari data lama");
  await api("POST", corrections, { requestId: randomUUID(), expectedRevision: 1, expectedRemainingAmount: 425,
    actualAmount: 1000, date: "2020-02-02", reason: "Verifikasi bank" });
  const stale = page.waitForResponse(endpoint);
  await save.click();
  expect((await stale).status()).toBe(409);
  await expect(dialog).toContainText("Verifikasi bank");
  await expect(balance).toContainText("2,50");
  await action("Koreksi cicilan").click();
  await dialog.getByRole("radio", { name: "Batalkan cicilan" }).check();
  const cancel = action("Batalkan cicilan");
  await expect(cancel).toBeDisabled();
  await expect(dialog.getByRole("status")).toContainText("12,50");
  await reason.fill("Pembayaran dikembalikan");
  await day.fill("2020-02-01");
  await expect(cancel).toBeDisabled();
  await day.fill("2020-02-03");
  await cancel.click();
  await expect(dialog).toContainText("Pembatalan cicilan");
  await expect(dialog).toContainText(/Revisi 3 dari .*10,00 menjadi .*0,00/);
  await expect(dialog).toContainText("Pembayaran dikembalikan");
  await expect(action("Koreksi cicilan")).toHaveCount(0);
  await expect(action("Catat pembayaran")).toBeVisible();
  await expect(balance).toContainText("12,50");
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await action("Tutup").click();
  await page.getByRole("link", { name: "Utang pemasok" }).click();
  await expect(page.getByRole("region", { name: "USD" })).toContainText("12,50");
  const stored = await api("GET", path);
  expect(stored).toMatchObject({ receivedAmount: 1250, paidAmount: 0, remainingAmount: 1250 });
  expect(stored.payments).toMatchObject([
    { kind: "installment_cancellation", revision: 3, amount: -1000, correctsPaymentId: paymentId },
    { kind: "installment_correction", revision: 2, amount: 175, correctsPaymentId: paymentId },
    { kind: "installment_correction", revision: 1, amount: -425, correctsPaymentId: paymentId },
    { id: paymentId, kind: "installment", amount: 1250, actualAmount: 0, revision: 3 },
  ]);
});
