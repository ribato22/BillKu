import { randomUUID } from "node:crypto";
import { expect, test, type Page, type Request } from "@playwright/test";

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
  const opening = (currencyCode: string) => api("POST", "reports/opening-balances", {
    requestId: randomUUID(), kind: "bank", account: "Bank pemasok", currencyCode, date: "2020-01-01", amount: 100000,
  });
  const book = (currencyCode: string) => api("GET", "reports/opening-balances?currencyCode=" + currencyCode);
  return { api, unpaid, opening, book };
}

async function checkRecorded(page: Page, kind: string, original: unknown) {
  const { requestId } = original as { requestId: string };
  const calls: string[] = [];
  const check = page.getByRole("dialog").getByRole("button", { name: "Periksa penyimpanan" });
  await expect(check).toBeVisible();
  const watch = (req: Request) => {
    const { pathname } = new URL(req.url());
    if (pathname.startsWith("/api/v1/purchase-orders/") &&
        (req.method() !== "GET" || pathname.includes("/requests/"))) calls.push(req.method() + " " + pathname);
  };
  page.on("request", watch);
  try {
    await check.click();
    await expect(page.getByRole("heading", { name: "Penyimpanan belum terkonfirmasi" })).toBeHidden();
    expect(calls).toEqual(["GET /api/v1/purchase-orders/requests/" + kind + "/" + requestId]);
  } finally {
    page.off("request", watch);
  }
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

test("supplier balances add historical and current orders with different USD precision", async ({ page }) => {
  const { api, unpaid } = await shop(page);
  await api("PATCH", "business", { defaultCurrencyCode: "USD" });
  const legacy = await unpaid("Kopi Lama", 700);
  await unpaid("Kopi Lama", 250);
  await unpaid("Kopi Baru", 100);
  await page.route("**/api/v1/purchase-orders/payables", async route => {
    const response = await route.fetch();
    const json = await response.json();
    const order = json.data[0].orders.find((row: { id: string }) => row.id === legacy.id);
    Object.assign(order, { currencyMinorUnit: 0, total: 7, receivedAmount: 7, remainingAmount: 7 });
    await route.fulfill({ response, json });
  });
  await page.goto("/dashboard/payables");
  const group = page.getByRole("region", { name: "USD" });
  await expect(group).toContainText(/US\$\s*10,50/);
  await expect(group.getByRole("heading", { name: "Kopi Lama" }).locator("..")).toContainText(/US\$\s*9,50/);
  await expect(group.getByRole("button", { name: new RegExp(legacy.orderNumber) })).toContainText(/US\$\s*7/);
});

test("historical supplier payments are shown once at the order date without a synthetic installment", async ({ page }) => {
  const { unpaid } = await shop(page);
  const order = await unpaid("Pemasok Lama", 500000);
  // Today's API only creates payments with a full history. Model a migrated total with no payment rows.
  const previous = { ...order, paidAmount: 200000, netPaidAmount: 200000, legacyPaymentAmount: "200000", remainingAmount: 300000 };
  await page.route("**/api/v1/purchase-orders/payables", route => route.fulfill({ json: { data: [{
    currencyCode: "IDR", currencyMinorUnit: 0, remainingAmount: 300000, overdueAmount: 0,
    pendingRefundAmount: 0, pendingReplacementQty: 0, orders: [previous],
  }] } }));
  await page.route("**/api/v1/purchase-orders/" + order.id, route => route.fulfill({ json: { data: previous } }));
  await page.goto("/dashboard/payables");
  const row = page.getByRole("button", { name: new RegExp(order.orderNumber) });
  await expect(row).toContainText(/300\.000.*Pembayaran lama.*200\.000.*1 Jan 2020/);
  await row.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/Pembayaran lama/)).toHaveCount(1);
  await expect(dialog).toContainText(/Sisa utang.*300\.000.*Pembayaran lama.*200\.000.*tanggal pesanan.*1 Jan 2020/);
  await expect(dialog.getByRole("button", { name: "Koreksi cicilan" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Catat pembayaran" })).toBeEnabled();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a mobile owner pays a supplier in installments with one entry after a lost response", async ({ page }) => {
  const { api, unpaid, opening, book } = await shop(page);
  const bank = await opening("USD");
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
  await expect(dialog.getByRole("combobox", { name: "Rekening sumber" })).toHaveCount(0);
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
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(bank.id);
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
  expect(original).toMatchObject({ cashAccountId: bank.id });
  await page.reload();
  await checkRecorded(page, "payment", original);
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
  expect(await book("USD")).toMatchObject({ accounts: [{ id: bank.id, book: { balance: 99075 } }] });
});

test("mobile supplier cash checks block shortages and charge only the increase on a revised installment", async ({ page }) => {
  const { api, unpaid, book } = await shop(page);
  const cash = await api("POST", "reports/opening-balances", {
    requestId: randomUUID(), kind: "cash", account: "Kas pembelian", currencyCode: "IDR", date: "2020-01-01", amount: 20000,
  });
  const order = await unpaid("Pemasok Tunai", 60000);
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Pemasok Tunai/ }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const figure = (name: string) => dialog.locator("dt").filter({ hasText: new RegExp("^" + name + "$") }).locator("../dd");
  await action("Catat pembayaran").click();
  const amount = dialog.getByLabel("Nominal pembayaran (IDR)");
  await amount.fill("30000");
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(cash.id);
  await expect(figure("Kas tersedia")).toHaveText(/Rp\s*20\.000/);
  await expect(figure("Kurang")).toHaveText(/Rp\s*10\.000/);
  await expect(action("Simpan pembayaran")).toBeDisabled();
  await amount.fill("15000");
  await expect(figure("Sisa kas")).toHaveText(/Rp\s*5\.000/);
  await action("Simpan pembayaran").click();
  await action("Koreksi cicilan").click();
  await dialog.getByLabel("Alasan koreksi").fill("Salah nominal");
  const revised = dialog.getByLabel("Nominal yang benar (IDR)");
  await revised.fill("21000");
  await expect(figure("Kas keluar")).toHaveText(/Rp\s*6\.000/);
  await expect(figure("Kurang")).toHaveText(/Rp\s*1\.000/);
  await expect(action("Simpan koreksi")).toBeDisabled();
  await revised.fill("20000");
  await expect(figure("Sisa kas")).toHaveText(/Rp\s*0$/);
  await action("Simpan koreksi").click();
  await expect(action("Koreksi cicilan")).toBeVisible();
  expect(await api("GET", "purchase-orders/" + order.id)).toMatchObject({ paidAmount: 20000, remainingAmount: 40000 });
  expect(await book("IDR")).toMatchObject({ accounts: [{ id: cash.id, book: { balance: 0 } }] });
});

test("a cash delivery keeps quantities and refreshes a stale preview when another purchase spends the funds", async ({ page }) => {
  const { api, unpaid } = await shop(page);
  const cash = await api("POST", "reports/opening-balances", {
    requestId: randomUUID(), kind: "cash", account: "Kas pembelian", currencyCode: "IDR", date: "2020-01-01", amount: 20000,
  });
  const other = await unpaid("Pemasok lain", 10000);
  const order = await api("POST", "purchase-orders", {
    requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "cash", vendorName: "Toko Label",
    items: [{ description: "Label", qty: 2, unitPrice: 10000 }],
  });
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Toko Label/ }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await action("Terima barang").click();
  await action("Isi semua sisa").click();
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(cash.id);
  await expect(dialog).toContainText(/Sisa kasRp\s*0/);
  await api("POST", "purchase-orders/" + other.id + "/payments", {
    requestId: randomUUID(), amount: 10000, cashAccountId: cash.id, expectedRemainingAmount: 10000,
  });
  const save = action("Simpan penerimaan");
  const result = page.waitForResponse("**/purchase-orders/" + order.id + "/receive");
  await save.click();
  expect((await result).status()).toBe(409);
  await expect(page.getByText(/Saldo kas tidak cukup/)).toBeVisible();
  await action("Periksa lagi").click();
  await expect(dialog).toContainText(/KurangRp\s*10\.000/);
  await expect(save).toBeDisabled();
  expect(await api("GET", "purchase-orders/" + order.id)).toMatchObject({ receivedAmount: 0, history: [], payments: [] });
});

test("a missing supplier installment in a new tab requires a successful lookup and explicit resend", async ({ page, context }) => {
  const { api, unpaid, opening, book } = await shop(page);
  const account = await opening("IDR");
  const order = await unpaid("Pemasok A", 60000);
  const path = "purchase-orders/" + order.id;
  const endpoint = "/api/v1/" + path + "/payments";
  const posts: { requestId: string; amount: number }[] = [];
  context.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(endpoint)) posts.push(request.postDataJSON());
  });
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Pemasok A/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Catat pembayaran" }).click();
  await dialog.getByLabel("Nominal pembayaran (IDR)").fill("15000");
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(account.id);
  await page.route("**" + endpoint, route => route.abort("connectionreset"), { times: 1 });
  await dialog.getByRole("button", { name: "Simpan pembayaran" }).click();
  await expect(dialog.getByRole("button", { name: "Periksa penyimpanan" })).toBeVisible();
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/dashboard/payables");
  const recovered = reopened.getByRole("dialog");
  const check = recovered.getByRole("button", { name: "Periksa penyimpanan" });
  const retry = recovered.getByRole("button", { name: "Kirim ulang" });
  const lookup = "/api/v1/purchase-orders/requests/payment/" + posts[0].requestId;
  await reopened.route(url => url.pathname === lookup, route => route.abort("connectionreset"), { times: 1 });
  const failedLookup = reopened.waitForEvent("requestfailed", req => new URL(req.url()).pathname === lookup);
  await check.click();
  expect((await failedLookup).method()).toBe("GET");
  await expect(check).toBeEnabled();
  await expect(retry).toHaveCount(0);
  const read = reopened.waitForRequest(req => new URL(req.url()).pathname === lookup);
  await check.click();
  expect((await read).method()).toBe("GET");
  await expect(retry).toBeEnabled();
  expect(posts).toHaveLength(1);
  expect(await api("GET", path)).toMatchObject({ paidAmount: 0, remainingAmount: 60000 });
  await retry.click();
  await expect(recovered.getByText("Pembayaran pemasok", { exact: true })).toHaveCount(1);
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  const stored = await api("GET", path);
  expect(stored).toMatchObject({ paidAmount: 15000, remainingAmount: 45000 });
  expect(stored.payments).toHaveLength(1);
  expect(await book("IDR")).toMatchObject({ accounts: [{ id: account.id, book: { balance: 85000 } }] });
});

test("cash deliveries and corrections update payments automatically and legacy receipts stay separate", async ({ page }) => {
  const { api, opening, book } = await shop(page);
  const bank = await opening("IDR");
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
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(bank.id);
  await action("Simpan penerimaan").click();
  await expect(dialog).toContainText("Tunai saat diterima");
  expect(await book("IDR")).toMatchObject({ accounts: [{ id: bank.id, book: { balance: 76000 } }] });
  await expect(action("Catat pembayaran")).toHaveCount(0);
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("1");
  await dialog.getByLabel("Alasan koreksi").fill("Kemasan rusak");
  await expect(dialog.getByRole("status")).toContainText(/Pembayaran tunai berkurang .*12\.000/);
  await action("Simpan koreksi").click();
  await expect(dialog).toContainText("Koreksi tunai");
  expect(await book("IDR")).toMatchObject({ accounts: [{ id: bank.id, book: { balance: 88000 } }] });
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
  await expect(action("Retur ke pemasok")).toHaveCount(0);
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
  await checkRecorded(page, "payment-correction", original);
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

test("a mobile purchase return correction recovers its original result and cancellation restores debt and stock", async ({ page, context }) => {
  test.setTimeout(90_000);
  const { api } = await shop(page);
  const product = await api("POST", "products", { name: "Kopi", price: 150000, trackStock: true });
  const order = await api("POST", "purchase-orders", {
    requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "credit", vendorName: "Kebun Kopi",
    items: [{ productId: product.id, expectedStockProductId: product.id, description: "Kopi", qty: 10, unitPrice: 100000 }],
  });
  const path = "purchase-orders/" + order.id;
  const receipt = await api("POST", path + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 10, expectedReceivedQty: 0, expectedStockProductId: product.id },
  ] });
  const line = receipt.history[0].items[0];
  const initial = await api("POST", path + "/receipts/" + line.id + "/returns", {
    requestId: randomUUID(), expectedVersion: line.returnVersion, mode: "refund", qty: 3, reason: "Segel rusak",
  });
  const details = () => api("GET", path);
  const stock = async () => (await api("GET", "products/" + product.id)).currentStock;
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Kebun Kopi/ }).click();
  const dialog = page.getByRole("dialog");
  const history = dialog.getByRole("region", { name: "Retur pembelian" });
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const start = action("Koreksi retur");
  const qty = dialog.getByLabel("Jumlah retur yang benar");
  const reason = dialog.getByLabel("Alasan koreksi");
  const preview = action("Tinjau perubahan");
  const confirm = dialog.getByRole("checkbox", { name: /sudah memeriksa dampak/ });
  const save = action("Simpan koreksi retur");
  await expect(start).toBeVisible();
  await start.click();
  await qty.fill("11");
  await expect(preview).toBeDisabled();
  await qty.fill("3");
  await expect(preview).toBeDisabled();
  await qty.fill("1");
  await preview.click();
  await expect(dialog.getByRole("status")).toContainText(/Rp\s?700\.000\s*→\s*Rp\s?900\.000/);
  await expect(dialog.getByRole("status")).toContainText("Stok akan bertambah 2 unit");
  expect(await stock()).toBe(7);
  expect((await details()).remainingAmount).toBe(700000);
  await expect(save).toBeDisabled();
  await reason.fill("Hanya satu segel rusak");
  await confirm.check();
  await context.setOffline(true);
  await expect(save).toBeDisabled();
  await context.setOffline(false);
  await expect(save).toBeEnabled();
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  let original: unknown;
  const correction = "**/api/v1/" + path + "/returns/" + initial.returns[0].id + "/corrections";
  await page.route(correction, async route => {
    original = route.request().postDataJSON();
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  expect(original).toMatchObject({ actualQty: 1, expectedVersion: initial.returns[0].correctionVersion, reviewVersion: expect.any(String) });
  await page.reload();
  await checkRecorded(page, "return-correction", original);
  await expect(history).toContainText("Retur dikoreksi dari 3 menjadi 1 unit");
  await expect(history).toContainText("Hanya satu segel rusak");
  await expect(start).toHaveCount(1);
  expect(await stock()).toBe(9);
  expect((await details()).remainingAmount).toBe(900000);
  await start.click();
  await dialog.getByRole("radio", { name: "Batalkan retur" }).check();
  await preview.click();
  await expect(dialog.getByRole("status")).toContainText(/Rp\s?900\.000\s*→\s*Rp\s?1\.000\.000/);
  await reason.fill("Pengiriman retur dibatalkan");
  await confirm.check();
  await action("Konfirmasi pembatalan").click();
  await expect(history).toContainText("Retur dibatalkan");
  await expect(start).toHaveCount(0);
  expect(await stock()).toBe(10);
  expect(await details()).toMatchObject({ remainingAmount: 1000000, pendingRefundAmount: 0, payments: [] });
});

async function cashReturn(page: Page, mode: "refund" | "replacement") {
  const { api } = await shop(page);
  await api("PATCH", "business", { defaultCurrencyCode: "USD" });
  const product = await api("POST", "products", { name: "Benang", price: 850, unit: "pak", currentStock: 0, trackStock: true });
  const order = await api("POST", "purchase-orders", {
    requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "cash", vendorName: "Toko Benang",
    items: [{ productId: product.id, expectedStockProductId: product.id, description: "Benang", qty: 4, unitPrice: 625 }],
  });
  const path = "purchase-orders/" + order.id;
  const receipt = await api("POST", path + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 4, expectedReceivedQty: 0, expectedStockProductId: product.id },
  ] });
  const line = receipt.history[0].items[0];
  const returnPath = path + "/receipts/" + line.id + "/returns";
  const pending = (await api("POST", returnPath, {
    requestId: randomUUID(), expectedVersion: line.returnVersion, mode, qty: 4, reason: "Kemasan rusak",
  })).returns[0];
  const claim = path + "/returns/" + pending.id;
  return { api, path, claim, pending, product, returnPath };
}

test("a missing purchase return correction needs explicit resend and a later settlement invalidates a stale review", async ({ page, context }) => {
  test.setTimeout(90_000);
  const { api, path, claim, product } = await cashReturn(page, "replacement");
  const endpoint = "/api/v1/" + claim + "/corrections";
  const posts: { requestId: string }[] = [];
  context.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(endpoint)) posts.push(request.postDataJSON());
  });
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Toko Benang/ }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const confirm = dialog.getByRole("checkbox", { name: /sudah memeriksa dampak/ });
  await action("Koreksi retur").click();
  await dialog.getByLabel("Jumlah retur yang benar").fill("2");
  await action("Tinjau perubahan").click();
  await expect(dialog.getByRole("status")).toContainText("Sisa pengganti yang ditunggu 2 unit");
  await expect(dialog.getByRole("status")).toContainText(/US\$\s*12,50/);
  await dialog.getByLabel("Alasan koreksi").fill("Dua kemasan utuh");
  await confirm.check();
  await page.route("**" + endpoint, route => route.abort("connectionreset"), { times: 1 });
  await action("Simpan koreksi retur").click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  await expect(action("Kirim ulang")).toHaveCount(0);
  const status = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/requests/return-correction/" + posts[0].requestId));
  await action("Periksa penyimpanan").click();
  expect((await status).method()).toBe("GET");
  await expect(action("Kirim ulang")).toBeEnabled();
  expect(posts).toHaveLength(1);
  expect((await api("GET", "products/" + product.id)).currentStock).toBe(0);
  await action("Kirim ulang").click();
  await expect(dialog).toContainText("Retur dikoreksi dari 4 menjadi 2 unit");
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  const corrected = await api("GET", path);
  expect(corrected).toMatchObject({ pendingReplacementQty: 2, remainingAmount: 0, netPaidAmount: 2500 });
  const active = corrected.returns.find((row: { qty: number }) => row.qty === 2);
  await action("Koreksi retur").click();
  await dialog.getByRole("radio", { name: "Batalkan retur" }).check();
  await action("Tinjau perubahan").click();
  await dialog.getByLabel("Alasan koreksi").fill("Batal retur");
  await confirm.check();
  const activeClaim = path + "/returns/" + active.id;
  await api("POST", activeClaim + "/settle", { requestId: randomUUID(), expectedVersion: active.settlementVersion,
    date: active.minimumSettlementDate, qty: 1 });
  const rejected = page.waitForResponse(res => res.url().endsWith(activeClaim + "/corrections"));
  await action("Konfirmasi pembatalan").click();
  expect((await rejected).status()).toBe(409);
  await expect(action("Koreksi retur")).toBeDisabled();
  expect((await api("GET", path)).pendingReplacementQty).toBe(1);
  expect((await api("GET", "products/" + product.id)).currentStock).toBe(3);
});

async function supplierSettlement(page: Page, mode: "refund" | "replacement") {
  const { api, path, claim, pending, product, returnPath } = await cashReturn(page, mode);
  const entry = (await api("POST", claim + "/settle", {
    requestId: randomUUID(), expectedVersion: pending.settlementVersion, date: pending.minimumSettlementDate,
    ...(mode === "refund" ? { amount: "2500", refundMethod: "transfer" } : { qty: 3 }),
  })).returns[0];
  const corrections = claim + "/settlements/" + entry.settlements[0].id + "/corrections";
  const details = () => api("GET", path);
  const stock = async () => (await api("GET", "products/" + product.id)).currentStock;
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Toko Benang/ }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const history = dialog.getByRole("region", { name: "Retur pembelian" });
  const reason = dialog.getByLabel("Alasan koreksi");
  const confirm = dialog.getByRole("checkbox", { name: /sudah memeriksa perubahan penerimaan/ });
  return { api, entry, corrections, details, stock, dialog, action, history, reason, confirm, returnPath };
}

test("a supplier refund correction survives a lost response and cancellation reopens the claim without debt", async ({ page, context }) => {
  test.setTimeout(90_000);
  const { api, entry, corrections, details, stock, dialog, action, history, reason, confirm } = await supplierSettlement(page, "refund");
  await expect(history).toContainText("Batalkan penerimaan");
  await expect(action("Koreksi retur")).toBeDisabled();
  const endpoint = "**/api/v1/" + corrections;
  const amount = dialog.getByLabel("Nominal yang benar (USD)");
  const day = dialog.getByLabel("Tanggal koreksi (WIB)");
  const save = action("Simpan koreksi");
  await action("Koreksi dana masuk").click();
  await amount.fill("25,01");
  await expect(dialog.getByRole("alert")).toContainText("25,00");
  await amount.fill("25,00");
  await expect(dialog.getByRole("alert")).toContainText("masih sama");
  await amount.fill("16,901");
  await expect(dialog.getByRole("alert")).toContainText("2 angka desimal");
  await amount.fill("16,90");
  await expect(dialog.getByRole("status")).toContainText(/Kas berkurang US\$\s*8,10/);
  await expect(dialog.getByRole("status")).toContainText(/Sisa dana yang ditunggu US\$\s*8,10/);
  await day.fill("2020-01-03");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await day.fill(entry.minimumSettlementDate);
  await reason.fill("  ");
  await confirm.check();
  await expect(save).toBeDisabled();
  await reason.fill("Biaya kirim tidak dikembalikan");
  await context.setOffline(true);
  await expect(save).toBeDisabled();
  await context.setOffline(false);
  await expect(save).toBeEnabled();
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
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
  expect(original).toMatchObject({ actualAmount: "1690", expectedVersion: entry.settlementVersion });
  await page.reload();
  await checkRecorded(page, "settlement-correction", original);
  await expect(history).toContainText(/Dana masuk US\$\s*25,00 → US\$\s*16,90/);
  await expect(history.getByText("Biaya kirim tidak dikembalikan")).toHaveCount(1);
  await expect(dialog).toContainText("Koreksi dana dari pemasok");
  const corrected = await details();
  expect(corrected).toMatchObject({ netPaidAmount: 810, pendingRefundAmount: 810, remainingAmount: 0 });
  expect(corrected.returns[0].settlements[0].corrections).toHaveLength(1);
  expect(corrected.payments).toHaveLength(3);

  await action("Koreksi dana masuk").click();
  await amount.fill("20");
  await expect(dialog.getByRole("status")).toContainText(/Kas bertambah US\$\s*3,10/);
  await reason.fill("Belum diperbarui");
  await confirm.check();
  await api("POST", corrections, { requestId: randomUUID(), expectedVersion: corrected.returns[0].settlementVersion,
    actualAmount: "2150", date: entry.minimumSettlementDate, reason: "Koreksi dari tab lain" });
  const stale = page.waitForResponse(endpoint);
  await save.click();
  expect((await stale).status()).toBe(409);
  await expect(history).toContainText("Koreksi dari tab lain");
  await action("Koreksi dana masuk").click();
  await dialog.getByRole("radio", { name: "Batalkan penerimaan" }).check();
  await expect(dialog.getByRole("status")).toContainText(/Sisa dana yang ditunggu US\$\s*25,00/);
  await reason.fill("Dana dibatalkan bank");
  await confirm.check();
  await action("Batalkan penerimaan").click();
  await expect(history).toContainText("Penerimaan dibatalkan");
  await expect(history).toContainText("Dana dibatalkan bank");
  await expect(action("Koreksi dana masuk")).toHaveCount(0);
  await expect(action("Catat dana masuk")).toBeVisible();
  expect(await details()).toMatchObject({ netPaidAmount: 2500, pendingRefundAmount: 2500, remainingAmount: 0 });
  expect(await stock()).toBe(0);
  await action("Tutup").click();
  await page.goto("/dashboard/payables");
  await expect(page.getByRole("button", { name: /Toko Benang|Menunggu dana dari pemasok/ })).toContainText(/US\$\s*25,00/);
});

test("supplier replacement corrections adjust stock, reopen claims and protect re-returned goods", async ({ page }) => {
  test.setTimeout(90_000);
  const { api, details, stock, dialog, history, action, reason, confirm, returnPath } = await supplierSettlement(page, "replacement");
  const qty = dialog.getByLabel("Jumlah pengganti yang benar");
  const save = action("Simpan koreksi");
  expect(await stock()).toBe(3);
  await action("Koreksi pengganti").click();
  await qty.fill("5");
  await expect(dialog.getByRole("alert")).toContainText("4 unit");
  await qty.fill("4");
  await expect(dialog.getByRole("status")).toContainText("Stok akan bertambah 1 unit");
  await reason.fill("Paket tambahan datang bersamaan");
  await confirm.check();
  await save.click();
  await expect(history).toContainText("Barang pengganti 3 → 4 unit");
  await expect(action("Terima pengganti")).toHaveCount(0);
  expect(await stock()).toBe(4);
  await action("Koreksi pengganti").click();
  await qty.fill("2");
  await expect(dialog.getByRole("status")).toContainText("Stok akan berkurang 2");
  await expect(dialog.getByRole("status")).toContainText("Sisa pengganti yang ditunggu 2 unit");
  await reason.fill("Dua paket untuk pesanan lain");
  await confirm.check();
  await save.click();
  await expect(history).toContainText("Barang pengganti 4 → 2 unit");
  expect(await stock()).toBe(2);
  await action("Terima pengganti").click();
  await dialog.getByRole("checkbox", { name: /sudah menerima 2 unit barang pengganti/ }).check();
  await action("Simpan penerimaan").click();
  await expect(action("Koreksi pengganti")).toHaveCount(2);
  expect(await stock()).toBe(4);
  await history.getByRole("article").filter({ hasNotText: "Dua paket" }).getByRole("button", { name: "Koreksi pengganti" }).click();
  await dialog.getByRole("radio", { name: "Batalkan penerimaan" }).check();
  await reason.fill("Kiriman dicatat dua kali");
  await confirm.check();
  await action("Batalkan penerimaan").click();
  await expect(history).toContainText("Kiriman dicatat dua kali");
  await expect(action("Koreksi pengganti")).toHaveCount(1);
  await expect(action("Retur barang pengganti")).toHaveCount(1);
  const reopened = await details();
  expect(reopened).toMatchObject({ pendingReplacementQty: 2, remainingAmount: 0, netPaidAmount: 2500 });
  expect(await stock()).toBe(2);
  const part = reopened.returns[0].settlements.find((row: { cancelled: boolean }) => !row.cancelled);
  await api("POST", returnPath, { requestId: randomUUID(), sourceSettlementId: part.id, expectedVersion: part.returnVersion,
    mode: "replacement", qty: 2, reason: "Cacat kembali" });
  await page.reload();
  await page.getByRole("button", { name: /Toko Benang/ }).click();
  await action("Koreksi pengganti").click();
  await qty.fill("1");
  await expect(dialog.getByRole("alert")).toContainText("Minimal 2 unit");
  await dialog.getByRole("radio", { name: "Batalkan penerimaan" }).check();
  await expect(dialog.getByRole("alert")).toContainText("sudah diretur lagi");
  await expect(action("Batalkan penerimaan")).toBeDisabled();
  expect(await stock()).toBe(0);
  await page.goto("/dashboard/stock");
  await page.getByRole("row").filter({ hasText: "Benang" }).getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Koreksi pengganti dari pemasok" })).toHaveCount(3);
});

test("partial supplier settlements support returning a replacement and retrying a USD refund once", async ({ page }) => {
  test.setTimeout(120_000);
  const { api, opening, book } = await shop(page);
  await api("PATCH", "business", { defaultCurrencyCode: "USD" });
  const bank = await opening("USD");
  const product = await api("POST", "products", { name: "Kain", price: 2000, unit: "pak", currentStock: 0, trackStock: true });
  const order = await api("POST", "purchase-orders", {
    requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "cash", vendorName: "Pemasok Kain",
    items: [{ productId: product.id, expectedStockProductId: product.id, description: "Kain", qty: 4, unitPrice: 1250 }],
  });
  const path = "purchase-orders/" + order.id;
  const details = () => api("GET", path);
  const stock = async () => (await api("GET", "products/" + product.id)).currentStock;
  const delivery = await api("POST", path + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 4, expectedReceivedQty: 0, expectedStockProductId: product.id },
  ] });
  const line = delivery.history[0].items[0];
  await api("POST", path + "/receipts/" + line.id + "/returns", {
    requestId: randomUUID(), expectedVersion: line.returnVersion, mode: "replacement", qty: 4, reason: "Warna keliru",
  });
  expect(await stock()).toBe(0);
  await page.goto("/dashboard/payables");
  const row = page.getByRole("button").filter({ hasText: order.orderNumber });
  await expect(row).toContainText("Menunggu 4 unit pengganti");
  await row.click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const history = dialog.getByRole("region", { name: "Retur pembelian" });
  const replacement = dialog.getByLabel("Jumlah pengganti diterima kali ini");
  const save = button("Simpan penerimaan");
  await button("Terima pengganti").click();
  await expect(replacement).toHaveValue("4");
  await expect(dialog.getByRole("combobox", { name: "Rekening penerima" })).toHaveCount(0);
  await replacement.fill("5");
  await expect(dialog.getByRole("alert")).toContainText("1 dan 4");
  await expect(save).toBeDisabled();
  await replacement.fill("2");
  await expect(dialog.getByRole("status")).toContainText("Sisa pengganti yang ditunggu 2 unit");
  await dialog.getByRole("checkbox", { name: /sudah menerima 2 unit barang pengganti/ }).check();
  await save.click();
  await expect(history).toContainText("Diterima 2 unit pengganti");
  expect(await stock()).toBe(2);
  await expect(button("Retur ke pemasok")).toHaveCount(0);
  const pending = (await details()).returns[0];
  expect(pending).toMatchObject({ status: "pending", remainingReplacementQty: 2, settlements: [{ qty: 2, returnableQty: 2 }] });
  await button("Retur barang pengganti").click();
  await expect(dialog).toContainText("Dari 2 unit pengganti");
  const returnQty = dialog.getByLabel("Jumlah yang diretur");
  await returnQty.fill("3");
  await expect(dialog.getByRole("alert")).toContainText("1 dan 2");
  await returnQty.fill("1");
  await expect(dialog.getByRole("status")).toContainText(/US\$\s*12,50/);
  await dialog.getByLabel("Alasan retur").fill("Satu pengganti sobek");
  await dialog.getByRole("checkbox", { name: /sudah saya kembalikan/ }).check();
  await button("Simpan retur").click();
  await expect(history).toContainText("Sudah diretur 1 · Bisa diretur lagi 1");
  expect(await stock()).toBe(1);
  const claim = (await details()).returns[0];
  expect(claim).toMatchObject({ sourceSettlementId: pending.settlements[0].id, remainingRefundAmount: 1250 });

  await button("Catat dana masuk").click();
  const amount = dialog.getByLabel("Dana diterima kali ini (USD)");
  const method = dialog.getByLabel("Metode penerimaan dana");
  await expect(amount).toHaveValue("12.50");
  await amount.fill("12.51");
  await expect(dialog.getByRole("alert")).toContainText("melebihi sisa dana");
  await amount.fill("4,257");
  await expect(dialog.getByRole("alert")).toContainText("2 angka desimal");
  await amount.fill("4,25");
  await expect(dialog.getByRole("status")).toContainText(/Sisa dana yang ditunggu US\$\s*8,25/);
  await method.selectOption("transfer");
  await dialog.getByRole("checkbox", { name: /sudah menerima US\$\s*4,25/ }).check();
  await dialog.getByRole("combobox", { name: "Rekening penerima" }).selectOption(bank.id);
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /sudah menerima US\$\s*4,25/ }).check();
  await amount.fill("4.25");
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /sudah menerima US\$\s*4,25/ }).check();
  await expect(save).toBeInViewport({ ratio: 1 });
  const endpoint = "**/api/v1/" + path + "/returns/" + claim.id + "/settle";
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(button("Periksa penyimpanan")).toBeVisible();
  expect(original).toMatchObject({ amount: "425", expectedVersion: claim.settlementVersion, cashAccountId: bank.id });
  await page.reload();
  await checkRecorded(page, "settlement", original);
  await expect(history).toContainText(/Diterima US\$\s*4,25 · Transfer bank/);
  const partial = await details();
  expect(partial).toMatchObject({ pendingRefundAmount: 825, pendingReplacementQty: 2, remainingAmount: 0, netPaidAmount: 4575 });
  expect(partial.returns[0].settlements).toHaveLength(1);
  expect(partial.payments).toHaveLength(2);
  expect(await book("USD")).toMatchObject({ accounts: [{ id: bank.id, book: { balance: 100425 } }] });
  await button("Tutup").click();
  await expect(row).toContainText(/Menunggu dana dari pemasok US\$\s*8,25/);
  await expect(row).toContainText("Menunggu 2 unit pengganti");
  await page.goto("/dashboard/reports/balance-sheet");
  await expect(page.getByRole("link", { name: "Dana yang ditunggu dari pemasok" }).locator("..")).toContainText(/US\$\s*8,25/);
  await expect(page.getByRole("link", { name: "Barang pengganti yang ditunggu" }).locator("..")).toContainText(/US\$\s*25,00/);
  await expect(page.getByText("Termasuk dana kembali dari pemasok").locator("..")).toContainText(/US\$\s*4,25/);
  await page.goto("/dashboard/payables");
  await row.click();
  await button("Catat dana masuk").click();
  await expect(amount).toHaveValue("8.25");
  const date = dialog.getByLabel("Tanggal diterima (WIB)");
  const today = await date.inputValue();
  await date.fill("2020-01-03");
  await expect(dialog.getByRole("alert")).toContainText("sejak penerimaan terakhir");
  await date.fill(today);
  await method.selectOption("cash");
  await dialog.getByRole("checkbox", { name: /sudah menerima US\$\s*8,25/ }).check();
  await save.click();
  await expect(history).toContainText(/Diterima US\$\s*8,25/);
  await expect(button("Catat dana masuk")).toHaveCount(0);
  await button("Terima pengganti").click();
  await expect(replacement).toHaveValue("2");
  await dialog.getByRole("checkbox", { name: /sudah menerima 2 unit barang pengganti/ }).check();
  await save.click();
  await expect(history).toContainText("Barang pengganti diterima");
  await expect(button("Retur barang pengganti")).toHaveCount(2);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await stock()).toBe(3);
  expect(await details()).toMatchObject({ pendingRefundAmount: 0, pendingReplacementQty: 0, netPaidAmount: 3750 });
  await button("Tutup").click();
  await expect(row).toHaveCount(0);
});

test("a mobile owner follows supplier refunds and replacements separately from debt, cash and stock", async ({ page, context }) => {
  const { api } = await shop(page);
  const product = await api("POST", "products", { name: "Beras", price: 13000, unit: "pak", currentStock: 0, trackStock: true });
  const order = await api("POST", "purchase-orders", {
    requestId: randomUUID(), orderDate: "2020-01-01", paymentTerms: "credit", vendorName: "Pemasok Sawah",
    items: [{ productId: product.id, expectedStockProductId: product.id, description: "Beras", qty: 5, unitPrice: 10000 }],
  });
  const path = "purchase-orders/" + order.id;
  const details = () => api("GET", path);
  const stock = async () => (await api("GET", "products/" + product.id)).currentStock;
  await api("POST", path + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 5, expectedReceivedQty: 0, expectedStockProductId: product.id },
  ] });
  await api("POST", path + "/payments", { requestId: randomUUID(), amount: 40000, expectedRemainingAmount: 50000,
    date: "2020-01-03", note: "Transfer awal" });
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const returnQty = dialog.getByLabel("Jumlah yang diretur");
  const returnReason = dialog.getByLabel("Alasan retur");
  const returned = dialog.getByRole("checkbox", { name: /sudah saya kembalikan/ });
  const history = dialog.getByRole("region", { name: "Retur pembelian" });
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Pemasok Sawah/ }).click();
  await action("Retur ke pemasok").click();
  await returnQty.fill("6");
  await expect(dialog.getByRole("alert")).toContainText("1 dan 5");
  await returnQty.fill("2");
  await expect(dialog.getByRole("status")).toContainText(/Utang berkurang Rp\s?10\.000/);
  await expect(dialog.getByRole("status")).toContainText(/Menunggu dana dari pemasok Rp\s?10\.000/);
  await returnReason.fill("Dua kemasan bocor");
  await expect(action("Simpan retur")).toBeDisabled();
  await returned.check();
  await context.setOffline(true);
  await expect(action("Simpan retur")).toBeDisabled();
  await context.setOffline(false);
  await expect(action("Simpan retur")).toBeInViewport({ ratio: 1 });
  await action("Simpan retur").click();
  await expect(history).toContainText("Dua kemasan bocor");
  await expect(dialog).toContainText(/Kas keluar bersihRp\s?40\.000/);
  await expect(action("Catat pembayaran")).toHaveCount(0);
  const initial = await details();
  expect(initial).toMatchObject({ receivedAmount: 30000, paidAmount: 30000, netPaidAmount: 40000, remainingAmount: 0,
    pendingRefundAmount: 10000, returns: [{ qty: 2, creditAmount: 10000, refundAmount: 10000, status: "pending" }] });
  expect(await stock()).toBe(3);
  await action("Koreksi cicilan").click();
  await dialog.getByLabel("Nominal yang benar (IDR)").fill("9999");
  await expect(dialog.getByRole("alert")).toContainText(/Nominal minimal Rp\s?10\.000/);
  await action("Kembali").click();
  await action("Retur ke pemasok").click();
  await dialog.getByRole("radio", { name: "Ganti barang" }).check();
  await returnQty.fill("1");
  await expect(dialog.getByRole("status")).toContainText("Utang dan pembayaran tetap sama");
  await returnReason.fill("Salah varian");
  await returned.check();
  await action("Simpan retur").click();
  await expect(history).toContainText("Menunggu 1 unit pengganti");
  expect(await stock()).toBe(2);
  await action("Koreksi penerimaan").click();
  await dialog.getByLabel("Jumlah yang sebenarnya diterima").fill("2");
  await dialog.getByLabel("Alasan koreksi").fill("Terlalu sedikit");
  await expect(dialog).toContainText("minimal 3 karena barang sudah diretur");
  await expect(action("Simpan koreksi")).toBeDisabled();
  await action("Kembali").click();
  await action("Tutup").click();
  await page.goto("/dashboard/reports/balance-sheet");
  const refund = page.getByRole("link", { name: "Dana yang ditunggu dari pemasok" });
  const replacement = page.getByRole("link", { name: "Barang pengganti yang ditunggu" });
  await expect(refund.locator("..")).toContainText(/Rp\s?10\.000/);
  await expect(replacement.locator("..")).toContainText(/Rp\s?10\.000/);

  await page.goto("/dashboard/payables");
  const outstanding = page.getByRole("button").filter({ hasText: order.orderNumber });
  await expect(outstanding).toContainText("Menunggu 1 unit pengganti");
  await expect(outstanding).toContainText(/Menunggu dana dari pemasok Rp\s?10\.000/);
  await outstanding.click();
  await action("Catat dana masuk").click();
  await dialog.getByRole("combobox", { name: "Metode penerimaan dana" }).selectOption("transfer");
  const date = dialog.getByLabel("Tanggal diterima (WIB)");
  const today = await date.inputValue();
  await date.fill("2020-01-03");
  await expect(dialog.getByRole("alert")).toContainText("sejak retur dicatat");
  await date.fill(today);
  await expect(action("Simpan penerimaan")).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /sudah menerima Rp\s?10\.000/ }).check();
  const settle = "**/api/v1/" + path + "/returns/" + initial.returns[0].id + "/settle";
  let original: unknown;
  await page.route(settle, async route => {
    original = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan penerimaan").click();
  await expect(action("Periksa penyimpanan")).toBeVisible();
  await page.reload();
  await checkRecorded(page, "settlement", original);
  await expect(history).toContainText("Dana sudah diterima · Transfer bank");
  await expect(action("Catat dana masuk")).toHaveCount(0);
  await expect(dialog).toContainText(/Kas keluar bersihRp\s?30\.000/);
  expect((await details()).payments).toHaveLength(2);
  await action("Terima pengganti").click();
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog).toContainText("Stok akan bertambah 1 unit");
  await dialog.getByRole("checkbox", { name: /sudah menerima 1 unit barang pengganti/ }).check();
  await action("Simpan penerimaan").click();
  await expect(history).toContainText("Barang pengganti diterima");
  await expect(action("Terima pengganti")).toHaveCount(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await stock()).toBe(3);
  expect(await details()).toMatchObject({ netPaidAmount: 30000, remainingAmount: 0, pendingRefundAmount: 0, pendingReplacementQty: 0 });
  await action("Tutup").click();
  await expect(page.getByRole("heading", { name: /Tidak ada utang pemasok/ })).toBeVisible();
  await page.goto("/dashboard/reports/balance-sheet");
  const month = page.getByLabel("Pilih bulan arus kas (WIB)");
  await month.fill(today.slice(0, 7));
  await expect(page.getByText("Termasuk dana kembali dari pemasok").locator("..")).toContainText(/Rp\s?10\.000/);
  await expect(refund).toHaveCount(0);
  await expect(replacement).toHaveCount(0);
  await page.goto("/dashboard/stock");
  await page.getByRole("row").filter({ hasText: "Beras" }).getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Retur ke pemasok" })).toHaveCount(2);
  await expect(dialog.getByRole("listitem").filter({ hasText: "Barang pengganti dari pemasok" })).toHaveCount(1);
});
