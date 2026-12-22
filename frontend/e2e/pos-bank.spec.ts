import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);
const bank = "bank-reconciliation";

async function setup(page: Page, url: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Kedai Rona", email: randomUUID() + "@example.test", password: "Pencairan-Kasir-26",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const res = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }

  const account = "Bank Rona";
  const { id: accountId } = await api("reports/opening-balances", {
    requestId: randomUUID(), account, kind: "bank", currencyCode: "IDR", date: day(-4), amount: 0,
  });
  const product = await api("products", {
    name: "Biji kopi", price: 50000, unitCost: 25000, trackStock: true, currentStock: 5,
  });
  const shift = await api("pos/sessions/open", { openingCash: 0 });
  const sell = (paymentMethod: string, qty: number) => api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), cashAccountId: accountId, paymentMethod,
    items: [{ productId: product.id, productName: product.name, unitPrice: 50000, qty }],
  });
  async function upload(reference: string, amount: number, date = day()) {
    const csv = "date,reference,description,amount,currency\n" + [date, reference, "Pencairan", amount, "IDR"].join(",");
    const input = { account, accountId, csv };
    const { reviewVersion } = await api(bank + "/preview", input);
    await api(bank + "/import", { ...input, reviewVersion, requestId: randomUUID(), acceptWarnings: true });
    return (await api(bank)).find((row: { reference: string }) => row.reference === reference);
  }
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const choose = (name: string) => dialog.getByRole("checkbox", { name: new RegExp(name) }).check();
  const open = async (name: string) => {
    await page.goto("/dashboard/payments/reconciliation?accountId=" + accountId);
    return page.getByRole("region", { name, exact: true });
  };
  const book = () => api("reports/opening-balances?currencyCode=IDR");
  return { api, accountId, shift, product, sell, upload, open, dialog, button, choose, book };
}

test("bulk QRIS selects across pages, verifies a withheld fee and leaves transfers alone", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const { api, shift, upload, open, dialog, button, book } = await setup(page, baseURL!);
  const path = "pos/sessions/" + shift.id + "/transactions";
  for (let i = 0; i < 26; i++) {
    await api(path, { requestId: randomUUID(), paymentMethod: i ? "qris" : "transfer",
      items: [{ productName: "Tiket", unitPrice: 10000 }] });
  }
  await upload("QR-BATCH", 248000);
  const row = await open("QR-BATCH");
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await button("QRIS massal").click();
  await button("Pilih semua 25 struk").click();
  await expect(button("Tinjau pencairan")).toBeDisabled();
  await dialog.getByLabel("Biaya pencairan").fill("1000");
  await expect(button("Gunakan selisih sebagai biaya")).toHaveCount(0);
  await expect(button("Tinjau pencairan")).toBeDisabled();
  await dialog.getByLabel("Biaya pencairan").fill("");
  await button("Gunakan selisih sebagai biaya").click();
  await button("Tinjau pencairan").click();
  await expect(dialog).toContainText("250.000");
  await expect(dialog).toContainText("248.000");
  await expect(dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  await button("Konfirmasi pencairan").click();
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  expect(await api("expenses")).toMatchObject([{ amount: "2000" }]);
  expect(await book()).toMatchObject({ accounts: [{ book: { balance: 248000 }, statement: { unmatched: 0 } }] });
});

test("the invoice flow warns about a POS transfer and linking that receipt never pays the invoice", async ({ page, baseURL }) => {
  const { api, product, sell, upload, open, dialog, button, choose, book } = await setup(page, baseURL!);
  const receipt = await sell("transfer", 2);
  const customer = await api("customers", { name: "Warung Pagi" });
  const invoice = await api("invoices", { customerId: customer.id, issueDate: day(-1), dueDate: day(),
    items: [{ description: "Pesanan lain", qty: 1, unitPrice: 100000 }] });
  await api("invoices/" + invoice.id + "/status", { status: "sent" }, "PATCH");
  await upload("POS-TRF", 100000);
  const row = await open("POS-TRF");
  await row.getByRole("button", { name: "Pilih faktur", exact: true }).click();
  await dialog.getByRole("radio", { name: new RegExp(invoice.invoiceNumber) }).click();
  await expect(dialog).toContainText("Penjualan kasir");
  await expect(dialog).toContainText(receipt.receiptNumber);
  await expect(button("Konfirmasi pembayaran")).toBeDisabled();
  await button("Batal").click();
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await choose(receipt.receiptNumber);
  await button("Tinjau pencairan").click();
  await button("Konfirmasi pencairan").click();
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Pilih faktur" })).toHaveCount(0);
  expect(await api("invoices/" + invoice.id + "/payments")).toHaveLength(0);
  expect(await api("reports/dashboard")).toMatchObject({ posCount: 1, revenue: { total: 100000, outstanding: 100000 } });
  expect(await book()).toMatchObject({ cash: 100000, difference: 0, accounts: [{
    book: { balance: 100000, entries: [{ kind: "pos", label: receipt.receiptNumber, linked: true, correctable: false }] },
    statement: { balance: 100000, unmatched: 0 },
  }] });
  expect((await api("products/" + product.id)).currentStock).toBe(3);
  // A second statement entry must not be able to claim an already-linked receipt.
  const other = await upload("POS-OTHER", 100000, day(-1));
  expect((await api(bank + "/" + other.id + "/pos-candidates")).receipts).toHaveLength(0);
});

test("a QRIS and card payout survives a lost reply, charges one fee and unlinks without reversing sales", async ({ page, baseURL }) => {
  const { api, accountId, product, sell, upload, open, dialog, button, choose, book } = await setup(page, baseURL!);
  const first = await sell("qris", 2);
  const second = await sell("debit_card", 1);
  const entry = await upload("POS-BATCH", 149000);
  const row = await open("POS-BATCH");
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await choose(first.receiptNumber);
  await choose(second.receiptNumber);
  const preview = button("Tinjau pencairan");
  await expect(preview).toBeDisabled();
  await dialog.getByLabel("Biaya pencairan").fill("1000");
  await preview.click();
  for (const value of ["150.000", "1.000", "149.000"]) await expect(dialog).toContainText(value);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const path = "**/" + bank + "/" + entry.id + "/pos";
  const posts: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/" + entry.id + "/pos")) posts.push(r.url().split(entry.id)[1]);
  });
  await page.route(path, async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("Konfirmasi pencairan").click();
  const check = page.getByRole("button", { name: "Periksa pencairan", exact: true });
  await expect(check).toBeVisible();
  await page.goto("/dashboard");
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  await center.getByRole("link", { name: /Pencairan kasir/ }).click();
  await check.click();
  await expect(check).toHaveCount(0);
  expect(posts).toEqual(["/pos", "/pos/status", "/pos/status"]);
  const unlink = row.getByRole("button", { name: "Lepas pencairan" });
  await expect(unlink).toBeVisible();
  expect(await api("expenses")).toMatchObject([{ amount: "1000", cashAccountId: accountId }]);
  const matched = await book();
  expect(matched).toMatchObject({ cash: 149000, difference: 0, accounts: [{
    book: { balance: 149000 }, statement: { balance: 149000, unmatched: 0 },
  }] });
  expect(matched.accounts[0].book.entries).toHaveLength(3);
  for (const posting of matched.accounts[0].book.entries) expect(posting).toMatchObject({ linked: true, correctable: false });

  async function verifySales(fee: number) {
    expect(await api("reports/profit-loss")).toMatchObject({ posCount: 2, revenue: 150000, costOfGoodsSold: 75000,
      grossProfit: 75000, totalExpenses: fee, netProfit: 75000 - fee });
    const ledger = await api("reports/general-ledger");
    expect(ledger.summary).toMatchObject({ totalCredit: 150000, totalDebit: fee });
    expect(ledger.entries.map((line: { type: string }) => line.type).sort()).toEqual([
      ...(fee ? ["EXPENSE"] : []), "OPENING_BALANCE", "POS_SALE", "POS_SALE",
    ]);
    expect((await api("products/" + product.id)).currentStock).toBe(2);
    expect(await api("pos/sessions/active")).toMatchObject({ totalTx: 2, totalSales: 150000, expectedCash: 0 });
  }
  await verifySales(1000);
  await unlink.click();
  await expect(button("Konfirmasi pelepasan")).toBeDisabled();
  const reason = "Pencairan untuk kelompok struk lain";
  await dialog.getByLabel("Alasan pelepasan").fill(reason);
  await page.route(path + "/unlink", async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.fulfill({ status: 502, body: "Bad Gateway" });
  }, { times: 1 });
  await button("Konfirmasi pelepasan").click();
  await expect(check).toBeVisible();
  await page.reload();
  await check.click();
  await expect(check).toHaveCount(0);
  expect(posts.slice(3)).toEqual(["/pos/unlink", "/pos/unlink/status"]);
  await expect(row.getByRole("button", { name: "Tautkan struk kasir" })).toBeVisible();
  expect(await api("expenses")).toEqual([]);
  expect(await book()).toMatchObject({ cash: 150000, difference: 0, accounts: [{
    book: { balance: 150000 }, statement: { balance: 149000, unmatched: 1 },
  }] });
  await verifySales(0);
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("heading", { name: "Pencairan kasir ditautkan" })).toHaveCount(1);
  await expect(dialog.getByRole("heading", { name: "Tautan pencairan kasir dilepas" })).toHaveCount(1);
  for (const value of [first.receiptNumber, second.receiptNumber, "1.000", reason]) await expect(dialog).toContainText(value);
});

test("only a verified missing payout can be retried, preserving the exact QRIS request across reload", async ({ page, baseURL }) => {
  const { api, sell, upload, open, dialog, button, choose } = await setup(page, baseURL!);
  const receipt = await sell("qris", 1);
  const entry = await upload("MISSING-QR", 49000);
  const row = await open("MISSING-QR");
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await button("QRIS massal").click();
  await choose(receipt.receiptNumber);
  await dialog.getByLabel("Biaya pencairan").fill("1000");
  await button("Tinjau pencairan").click();
  const path = "**/" + bank + "/" + entry.id + "/pos";
  const posts: string[] = [];
  await page.route(path, async route => {
    posts.push(route.request().postData()!);
    if (posts.length === 1) await route.abort("connectionreset");
    else await route.continue();
  });
  await button("Konfirmasi pencairan").click();
  const check = page.getByRole("button", { name: "Periksa pencairan", exact: true });
  const retry = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await expect(check).toBeVisible();
  await page.reload();
  await page.route(path + "/status", route => route.fulfill({ json: { data: { status: "other" } } }), { times: 1 });
  await check.click();
  await expect(page.getByText(/Status pencairan belum dapat diperiksa/)).toBeVisible();
  await expect(retry).toHaveCount(0);
  await check.click();
  await expect(retry).toBeVisible();
  expect(posts).toHaveLength(1);
  await retry.click();
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toBe(posts[0]);
  expect(JSON.parse(posts[1])).toMatchObject({ fee: 1000, qrisBatch: true });
  expect(await api("expenses")).toMatchObject([{ amount: "1000" }]);
});

test("a competing match prevents retry and requires acknowledgement before forgetting the local request", async ({ page, baseURL }) => {
  const { api, sell, upload, open, button, choose } = await setup(page, baseURL!);
  const receipt = await sell("transfer", 1);
  const entry = await upload("CHANGED-POS", 50000);
  const row = await open("CHANGED-POS");
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await choose(receipt.receiptNumber);
  await button("Tinjau pencairan").click();
  const path = bank + "/" + entry.id + "/pos";
  let request: object = {};
  await page.route("**/" + path, async route => {
    request = route.request().postDataJSON();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("Konfirmasi pencairan").click();
  const check = page.getByRole("button", { name: "Periksa pencairan", exact: true });
  await expect(check).toBeVisible();
  await api(path, { ...request, requestId: randomUUID() });
  await page.reload();
  await check.click();
  await expect(page.getByText(/Mutasi atau pencairan sudah berubah/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Kirim ulang", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Tutup pemeriksaan" }).click();
  await expect(check).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  expect(await api("expenses")).toEqual([]);
});
