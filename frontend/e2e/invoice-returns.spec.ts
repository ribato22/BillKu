import { randomUUID } from "node:crypto";
import { test, expect, type Page, type Request } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
});

async function store(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Return-BillKu-test", businessName: "Kedai Retur",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { headers, data, method });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("customers", { name: "Pelanggan Retur" });
  async function issue(items: object[], taxEnabled = false) {
    const invoice = await api("invoices", {
      customerId: customer.id, issueDate: "2026-01-01", dueDate: "2026-01-31", items,
      taxEnabled, taxRateBps: taxEnabled ? 1000 : 0,
    });
    const path = "invoices/" + invoice.id;
    await api(path + "/status", { status: "sent" }, "PATCH");
    return { path, id: invoice.id };
  }
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const returns = page.getByRole("region", { name: "Retur penjualan" });
  const opening = () => api("reports/opening-balances", {
    requestId: randomUUID(), kind: "bank", account: "Bank retur", currencyCode: "IDR", date: "2026-01-01", amount: 0,
  });
  const book = () => api("reports/opening-balances?currencyCode=IDR");
  async function checkExports(path: string, refund: number, net: number, credit: number, balance: number) {
    const one = await page.request.get("/api/v1/" + path + "/csv", { headers });
    const list = await page.request.get("/api/v1/reports/export/invoices", { headers });
    expect(one.ok() && list.ok()).toBe(true);
    const csv = await one.text();
    expect(csv).toContain(",,,Dana dikembalikan," + refund + "\n");
    expect(csv).toContain(",,,Pembayaran setelah pengembalian dana," + net + "\n");
    expect(csv).toContain(",,,Nota kredit," + credit + "\n");
    expect(csv).toContain(",,,Sisa tagihan," + balance + "\n");
    const [columns, row] = (await list.text()).trim().split("\n");
    expect(columns.endsWith("Applied Credit,Remaining,Refunded,Net Paid,Book Remaining,Collectible,Pending Posting")).toBe(true);
    expect(row.split(",").slice(-7)).toEqual([credit, balance, refund, net, balance, balance, "no"].map(v => '"' + v + '"'));
  }
  return { api, issue, dialog, action, returns, opening, book, checkExports };
}

async function checkSaved(page: Page, endpoint: string, revisionId?: string) {
  const methods: string[] = [];
  const prefix = "/api/v1/" + endpoint;
  const record = (req: Request) => {
    if (req.url().includes(prefix) && (req.method() !== "GET" || req.url().includes("/requests/"))) {
      methods.push(req.method());
      if (revisionId) expect(new URL(req.url()).searchParams.get("revisionId")).toBe(revisionId);
    }
  };
  page.on("request", record);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Periksa penyimpanan", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(methods).toEqual(["GET"]);
  page.off("request", record);
}

test("a return shows the physical cash shortfall and allows changing the source before posting", async ({ page }) => {
  const { api, issue, returns, dialog, action, opening } = await store(page);
  const drawer = await api("reports/opening-balances", {
    requestId: randomUUID(), kind: "cash", account: "Laci", currencyCode: "IDR", date: "2026-01-01", amount: 15000,
  });
  const bank = await opening();
  const { path } = await issue([{ description: "Buku", qty: 2, unitPrice: 20000 }]);
  await api(path + "/payments", { amount: 40000, date: "2026-01-12", method: "cash" });
  await page.goto("/dashboard/" + path);
  await returns.getByRole("button", { name: "Catat retur" }).click();
  await dialog.getByLabel("Jumlah retur").fill("1");
  await dialog.getByLabel("Alasan retur").fill("Ukuran salah");
  await action("Pratinjau retur").click();
  const method = dialog.getByRole("combobox", { name: "Metode pengembalian" });
  const account = dialog.getByRole("combobox", { name: "Rekening sumber" });
  await method.selectOption("cash");
  await account.selectOption(drawer.id);
  await expect(dialog).toContainText(/Rp\s?5\.000/);
  await expect(action("Simpan retur")).toBeDisabled();
  await method.selectOption("transfer");
  await account.selectOption(bank.id);
  await expect(dialog).not.toContainText(/Rp\s?5\.000/);
  await dialog.getByRole("checkbox", { name: /sudah mengembalikan/ }).check();
  await expect(action("Simpan retur")).toBeEnabled();
  await action("Simpan retur").click();
  await expect(dialog).toBeHidden();
  expect((await api(path + "/returns")).history).toMatchObject([{ refundAmount: 20000 }]);
});

test("return after tab closure shows the saved cash refund once and checks without another write", async ({ page, context }) => {
  const { api, issue, returns, dialog, action } = await store(page);
  const { path } = await issue([{ description: "Buku", qty: 2, unitPrice: 20000 }]);
  await api(path + "/payments", { amount: 40000, date: "2026-01-12", method: "cash" });
  await page.goto("/dashboard/" + path);
  await returns.getByRole("button", { name: "Catat retur" }).click();
  await dialog.getByLabel("Jumlah retur").fill("1");
  await dialog.getByLabel("Alasan retur").fill("Barang dikembalikan");
  await action("Pratinjau retur").click();
  await dialog.getByRole("combobox", { name: "Metode pengembalian" }).selectOption("cash");
  await dialog.getByRole("checkbox", { name: /sudah mengembalikan/ }).check();
  await page.route("**/api/v1/" + path + "/returns", async route => {
    const res = await route.fetch();
    expect(res.ok()).toBeTruthy();
    await res.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan retur").click();
  await expect(dialog).toContainText("Jangan kirim uang lagi");
  await page.close();
  const next = await context.newPage();
  await next.goto("/dashboard");
  const review = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await review.getByRole("button", { name: "Periksa semua" }).click();
  await expect(review).toContainText("Sudah tersimpan");
  await review.getByRole("link", { name: /Retur penjualan/ }).click();
  await expect(next.getByRole("dialog")).toContainText(/20\.000/);
  await checkSaved(next, path + "/returns");
  const state = await api(path + "/returns");
  expect(state.history).toMatchObject([{ status: "active", refundAmount: 20000 }]);
  await expect(next.getByRole("region", { name: "Retur penjualan" })).toContainText(state.history[0].returnNumber);
  expect(await api(path)).toMatchObject({ remaining: 0, totalPaid: 40000, netPaid: 20000 });
  await next.goto("/dashboard");
  await expect(next.getByRole("heading", { name: "Ringkasan usaha", exact: true })).toBeVisible();
  await expect(review).toHaveCount(0);
});

test("a lost sales return waits for review and explicit retry after an unsuccessful discard check", async ({ page }) => {
  const { api, issue, returns, dialog, action } = await store(page);
  const { path } = await issue([{ description: "Kain", qty: 5, unitPrice: 10000 }]);
  await page.goto("/dashboard/" + path);
  await returns.getByRole("button", { name: "Catat retur" }).click();
  await dialog.getByLabel("Jumlah retur").fill("2");
  await dialog.getByLabel("Alasan retur").fill("Kain rusak");
  await action("Pratinjau retur").click();
  const endpoint = "/api/v1/" + path + "/returns";
  const attempts: unknown[] = [];
  page.on("request", req => { if (req.method() === "POST" && req.url().endsWith(endpoint)) attempts.push(req.postDataJSON()); });
  await page.route("**" + endpoint, route => route.abort("connectionreset"), { times: 1 });
  await action("Simpan retur").click();
  await action("Periksa penyimpanan").click();
  await expect(action("Kirim ulang")).toBeEnabled();
  expect(attempts).toHaveLength(1);
  await page.route("**" + endpoint + "/requests/**", route => route.abort("connectionreset"), { times: 1 });
  page.once("dialog", d => d.accept());
  await action("Buang draf").click();
  await expect(action("Periksa penyimpanan")).toBeEnabled();
  await page.reload();
  await action("Periksa penyimpanan").click();
  await expect(action("Kirim ulang")).toBeEnabled();
  expect((await api(path + "/returns")).history).toHaveLength(0);
  await action("Kirim ulang").click();
  await expect(returns.getByRole("article")).toHaveCount(1);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(await api(path)).toMatchObject({ remaining: 30000, totalCredited: 20000 });
});

test("mixed invoice credit, refund and restock survive a lost response once and produce a private customer receipt", async ({ page, browser, baseURL }) => {
  const { api, issue, dialog, action, returns, opening, book, checkExports } = await store(page);
  const bank = await opening();
  // Simulate only the operating system handoff. The guest opens the real receipt.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async (data: ShareData) => {
      if (!navigator.userActivation.isActive) throw new DOMException("Tap required", "NotAllowedError");
      document.body.dataset.shared = JSON.stringify(data);
    } });
  });
  const product = await api("products", { name: "Teh", price: 10000, unitCost: 6000, unit: "pak", currentStock: 8, trackStock: true });
  const { id, path } = await issue([{ description: "Teh", productId: product.id, qty: 5, unitPrice: 10000 }], true);
  await api(path + "/payments", { amount: 44000, date: "2026-01-12", method: "cash" });
  const before = await api(path);
  const item = before.items[0].id;
  const note = await api("delivery-notes", { invoiceId: id, recipient: "Pelanggan Retur", deliveryDate: "2026-01-10",
    items: [{ invoiceItemId: item, description: "Teh", qty: 3, unit: "pak" }] });
  await api("delivery-notes/" + note.id + "/confirm", {});
  await page.goto("/dashboard/" + path);
  await returns.getByRole("button", { name: "Catat retur" }).click();
  const qty = dialog.getByLabel("Jumlah retur");
  const restock = dialog.getByRole("checkbox", { name: /Kembalikan ke stok/ });
  await qty.fill("1,5");
  await expect(dialog.getByRole("alert")).toContainText("bulat");
  await qty.fill("4");
  await expect(restock).toBeDisabled();
  await qty.fill("2");
  await restock.check();
  await expect(action("Pratinjau retur")).toBeDisabled();
  await dialog.getByLabel("Alasan retur").fill("Catatan internal pemilik");
  await action("Pratinjau retur").click();
  const line = (label: string) => dialog.locator("dl > div").filter({ hasText: label }).locator("dd");
  await expect(line("Nilai retur")).toHaveText(/Rp\s?22\.000/);
  await expect(line("Potongan tagihan")).toHaveText(/Rp\s?11\.000/);
  await expect(line("Pengembalian dana")).toHaveText(/Rp\s?11\.000/);
  await expect(line("Sisa setelah retur")).toHaveText(/Rp\s?0/);
  await expect(action("Simpan retur")).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Metode pengembalian" }).selectOption("transfer");
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(bank.id);
  await expect(action("Simpan retur")).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /sudah mengembalikan .*11\.000/ }).check();
  await expect(action("Simpan retur")).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const endpoint = "**/api/v1/" + path + "/returns";
  let first: unknown;
  await page.route(endpoint, async route => {
    first = route.request().postDataJSON();
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await action("Simpan retur").click();
  await expect(dialog).toContainText("Jangan kirim uang lagi");
  expect(first).toMatchObject({ requestId: expect.any(String), confirmedRefundAmount: 11000, refundMethod: "transfer", cashAccountId: bank.id,
    items: [{ invoiceItemId: item, qty: 2, restock: true }] });
  await page.reload();
  await checkSaved(page, path + "/returns");
  await expect(dialog).toBeHidden();
  await expect(returns.getByRole("article")).toHaveCount(1);
  await expect(returns).toContainText("Transfer bank");
  await expect(page.getByRole("region", { name: "Margin setelah retur" })).toContainText(/12\.000/);
  const state = await api(path + "/returns");
  expect(state.remaining).toBe(0);
  expect(state.history).toMatchObject([{ creditAmount: 11000, refundAmount: 11000, remainingAfter: 0 }]);
  await checkExports(path, 11000, 33000, 11000, 0);
  await expect(page.getByText("Dana dikembalikan", { exact: true }).locator("..")).toContainText(/Rp\s?11\.000/);
  await expect(page.getByText("Pembayaran setelah pengembalian dana", { exact: true }).locator("..")).toContainText(/Rp\s?33\.000/);
  expect(await book()).toMatchObject({ cash: 33000, accounts: [{ id: bank.id, book: { balance: -11000 } }] });
  expect(state.items[0]).toMatchObject({ availableQty: 3, restockableQty: 1 });
  expect((await api(path)).status).toBe("paid");
  const proof = state.history[0];
  const url = "/retur/" + proof.publicId;
  await expect(returns.getByRole("link", { name: "Buka bukti retur" })).toHaveAttribute("href", url);
  await returns.getByRole("button", { name: "Bagikan bukti retur" }).click();
  expect(await page.evaluate(() => JSON.parse(document.body.dataset.shared || "null"))).toEqual({
    title: "Bukti retur " + proof.returnNumber, url: new URL(url, baseURL).href,
  });
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (url: string) => { document.body.dataset.copied = url; },
  } }));
  await returns.getByRole("button", { name: "Salin tautan retur" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", new URL(url, baseURL).href);
  const guest = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    await guest.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    await guest.goto(url);
    await expect(guest.getByRole("heading", { name: "Bukti retur" })).toBeVisible();
    await expect(guest.getByText(proof.returnNumber, { exact: false }).first()).toBeVisible();
    await expect(guest.getByText("Catatan internal pemilik")).toHaveCount(0);
    await expect(guest.getByText("Bank retur")).toHaveCount(0);
    expect((await guest.request.get("/api/v1/" + path + "/returns")).status()).toBe(401);
  } finally { await guest.close(); }
  await page.goto("/dashboard/stock");
  await page.getByRole("row").filter({ hasText: product.name }).getByRole("button", { name: "Kartu stok" }).click();
  const movements = dialog.getByRole("listitem").filter({ hasText: "Retur penjualan" });
  await expect(movements).toHaveCount(1);
  await expect(movements).toContainText("5 → 7 pak");
  await expect(movements).toContainText(proof.returnNumber);
  await page.goto("/dashboard/reports/profit-loss");
  const to = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jakarta" }).format(new Date(proof.createdAt));
  await page.getByLabel("Tanggal Mulai").fill("2026-01-01");
  await page.getByLabel("Tanggal Akhir").fill(to);
  await page.getByRole("button", { name: "Buat Laporan" }).click();
  await expect(page.getByText(/Retur bruto .*22\.000.*Dana dikembalikan .*11\.000/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Laba Kotor" })).toContainText(/12\.000/);
  await page.goto("/dashboard/reports/balance-sheet");
  const refund = page.getByText(/Saldo kas sudah dikurangi pengembalian dana pelanggan sebesar Rp\s?11\.000/);
  await expect(refund).toBeVisible();
  await expect(refund.locator("../..")).toContainText(/Rp\s?33\.000/);
  const month = page.getByLabel("Pilih bulan arus kas (WIB)");
  await month.fill(to.slice(0, 7));
  const flow = (label: string) => page.getByText(label, { exact: true }).locator("..").locator("dd");
  await expect(flow("Termasuk pengembalian dana pelanggan")).toHaveText(/Rp\s?11\.000/);
  await expect(flow("Kas keluar")).toHaveText(/Rp\s?11\.000/);
  await month.fill("2025-01");
  await expect(flow("Kas keluar")).toHaveText(/Rp\s?0$/);
  await expect(page.getByText("Termasuk pengembalian dana pelanggan", { exact: true })).toHaveCount(0);
});

test("a changing balance invalidates a preview and a fractional credit updates the open invoice without a refund", async ({ page }) => {
  const { api, issue, dialog, action, returns } = await store(page);
  const { path } = await issue([{ description: "Kain", qty: 2, unitPrice: 10000 }]);
  await page.goto("/dashboard/" + path);
  async function select() {
    await returns.getByRole("button", { name: "Catat retur" }).click();
    await dialog.getByLabel("Jumlah retur").fill("0,5");
    await dialog.getByLabel("Alasan retur").fill("Kain rusak");
  }
  await select();
  await api(path + "/payments", { amount: 10000, method: "cash", date: "2026-01-12" });
  await action("Pratinjau retur").click();
  await expect(dialog.getByRole("alert")).toContainText("Faktur berubah");
  await action("Muat ulang faktur").click();
  await select();
  await action("Pratinjau retur").click();
  await expect(dialog).toContainText("Tidak ada uang yang perlu dikembalikan");
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await page.route("**/api/v1/" + path, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await action("Simpan retur").click();
  await expect(page.getByRole("alert").filter({ hasText: "Gagal memuat data invoice" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Catat Pembayaran" })).toHaveCount(0);
  await page.getByRole("button", { name: "Coba lagi", exact: true }).click();
  await expect(returns.getByRole("article")).toContainText("Kain rusak");
  await expect(returns.getByRole("article")).toContainText("5.000");
  const after = await api(path);
  expect(after).toMatchObject({ remaining: 5000, totalCredited: 5000 });
  await expect(page.getByText(after.creditNotes[0].creditNoteNumber, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Batalkan kredit" })).toHaveCount(0);
  await page.goto("/dashboard/receivables");
  await expect(page.getByRole("row").filter({ hasText: "Pelanggan Retur" })).toContainText(/Rp\s?5\.000/);
});

test("a corrected return only moves the refund and stock difference, and cancellation reopens the balance", async ({ page, browser, baseURL }) => {
  const { api, issue, dialog, action, returns, opening, book, checkExports } = await store(page);
  const bank = await opening();
  const product = await api("products", { name: "Cokelat", price: 10000, unitCost: 6000, unit: "pak", currentStock: 8, trackStock: true });
  const { id, path } = await issue([{ description: product.name, productId: product.id, qty: 5, unitPrice: 10000 }]);
  await api(path + "/payments", { amount: 40000, date: "2026-01-12", method: "cash" });
  const invoiceItemId = (await api(path)).items[0].id;
  const note = await api("delivery-notes", { invoiceId: id, recipient: "Pelanggan Retur", deliveryDate: "2026-01-10",
    items: [{ invoiceItemId, description: product.name, qty: 3, unit: "pak" }] });
  await api("delivery-notes/" + note.id + "/confirm", {});
  const endpoint = path + "/returns";
  const original = await api(endpoint, { requestId: randomUUID(), expectedVersion: (await api(endpoint)).version,
    reason: "Retur awal", confirmedRefundAmount: 10000, refundMethod: "cash", items: [{ invoiceItemId, qty: 2, restock: true }] });
  expect((await api("products/" + product.id)).currentStock).toBe(7);
  await page.goto("/dashboard/" + path);
  const edit = returns.getByRole("button", { name: "Koreksi retur" });
  await edit.click();
  const qty = dialog.getByLabel("Jumlah retur");
  await expect(qty).toHaveValue("2");
  await expect(dialog.getByRole("checkbox", { name: /Kembalikan ke stok.*3 unit/ })).toBeChecked();
  await dialog.getByLabel("Alasan perubahan").fill("Satu pak terlewat");
  await expect(action("Pratinjau retur")).toBeDisabled();
  await qty.fill("3");
  await action("Pratinjau retur").click();
  await expect(dialog).toContainText(/Tambahan dana untuk pelanggan Rp\s?10\.000/);
  await expect(dialog).toContainText("Perubahan stok Cokelat · +1");
  const save = action("Simpan koreksi");
  await expect(save).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Metode pengembalian" }).selectOption("transfer");
  await dialog.getByRole("combobox", { name: "Rekening sumber" }).selectOption(bank.id);
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /tambahan Rp\s?10\.000/ }).check();
  await expect(save).toBeInViewport({ ratio: 1 });
  const target = "**/api/v1/" + endpoint + "/" + original.id + "/revisions";
  let first: unknown;
  await page.route(target, async route => {
    first = route.request().postDataJSON();
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(dialog).toContainText("Jangan kirim uang lagi");
  expect(first).toMatchObject({ confirmedRefundDelta: 10000, refundMethod: "transfer", requestId: expect.any(String), cashAccountId: bank.id,
    items: [{ invoiceItemId, qty: 3, restock: true }] });
  await page.reload();
  await checkSaved(page, endpoint, original.id);
  await expect(returns.getByRole("article")).toHaveCount(2);
  await expect(returns).toContainText("Retur dikoreksi");
  expect(await book()).toMatchObject({ accounts: [{ id: bank.id, book: { balance: -10000 } }] });
  const updated = await api(endpoint);
  expect(updated.history).toMatchObject([
    { status: "active", refundAmount: 20000, creditAmount: 10000 },
    { status: "corrected", replacementNumber: updated.history[0].returnNumber },
  ]);
  await expect(returns).toContainText("Diganti dengan " + updated.history[0].returnNumber);
  await checkExports(path, 20000, 20000, 10000, 0);
  await expect(page.getByText("Pembayaran setelah pengembalian dana", { exact: true }).locator("..")).toContainText(/Rp\s?20\.000/);
  expect((await api("products/" + product.id)).currentStock).toBe(8);
  await expect(edit).toHaveCount(1);
  await edit.click();
  await qty.fill("2");
  await dialog.getByLabel("Alasan perubahan").fill("Pemeriksaan ulang");
  await action("Pratinjau retur").click();
  await expect(dialog).toContainText(/diterima kembali dari pelanggan Rp\s?10\.000/);
  await expect(dialog).toContainText("Perubahan stok Cokelat · -1");
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(save).toBeDisabled();
  const confirm = dialog.getByRole("checkbox", { name: /sudah menerima kembali Rp\s?10\.000/ });
  await confirm.check();
  const decrease = page.waitForRequest("**/" + updated.history[0].id + "/revisions");
  await save.click();
  const decreaseBody = (await decrease).postDataJSON();
  expect(decreaseBody.confirmedRefundDelta).toBe(-10000);
  expect(decreaseBody).not.toHaveProperty("refundMethod");
  expect(decreaseBody).not.toHaveProperty("cashAccountId");
  await expect(returns.getByRole("article")).toHaveCount(3);
  expect((await api("products/" + product.id)).currentStock).toBe(7);
  const replacement = (await api(endpoint)).history[0];
  await returns.getByRole("button", { name: "Batalkan retur" }).click();
  await dialog.getByLabel("Alasan perubahan").fill("Pelanggan mengambil barang kembali");
  await action("Pratinjau retur").click();
  await expect(dialog).toContainText("Perubahan stok Cokelat · -2");
  await expect(dialog).toContainText(/Sisa setelah returRp\s?10\.000/);
  const cancel = action("Ya, batalkan retur");
  await expect(cancel).toBeDisabled();
  await confirm.check();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.route("**/api/v1/" + endpoint + "/" + replacement.id + "/revisions", async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBeTruthy();
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await cancel.click();
  await expect(action("Periksa penyimpanan")).toBeEnabled();
  await page.reload();
  await checkSaved(page, endpoint, replacement.id);
  await expect(returns).toContainText("Retur dibatalkan");
  expect(await book()).toMatchObject({ accounts: [{ id: bank.id, book: { balance: 0 } }] });
  await expect(returns.getByRole("button", { name: "Batalkan retur" })).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await expect(returns.getByRole("button", { name: "Salin tautan retur" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Catat Pembayaran" }).first()).toBeVisible();
  expect(await api(path)).toMatchObject({ remaining: 10000, totalCredited: 0 });
  await checkExports(path, 0, 40000, 0, 10000);
  await expect(page.getByText("Pembayaran setelah pengembalian dana", { exact: true })).toHaveCount(0);
  expect((await api("products/" + product.id)).currentStock).toBe(5);
  const guest = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    await guest.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    await guest.goto("/retur/" + original.publicId);
    await expect(guest.getByRole("heading", { name: "Bukti retur dikoreksi" })).toBeVisible();
    await expect(guest.getByText(updated.history[0].returnNumber, { exact: false }).first()).toBeVisible();
    await guest.goto("/retur/" + replacement.publicId);
    await expect(guest.getByRole("heading", { name: "Bukti retur dibatalkan" })).toBeVisible();
    await expect(guest.getByText("Pelanggan mengambil barang kembali")).toHaveCount(0);
  } finally { await guest.close(); }
  await page.goto("/dashboard/stock");
  await page.getByRole("row").filter({ hasText: product.name }).getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Koreksi retur" })).toHaveCount(3);
});
