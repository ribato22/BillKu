import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 780 }, timezoneId: "America/Los_Angeles" });

const wib = new Date(Date.now() + 7 * 3_600_000);
const month = new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
const date = month + "-18";
const expense = (day = date) => ({
  idempotencyKey: randomUUID(), amount: 15000, currencyCode: "IDR",
  form: { amount: "15000", date: day, categoryType: "operational", description: "Kurir", vendorName: "", notes: "" },
});

async function owner(page: Page) {
  const response = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-review-owner", businessName: "Warung Tunai",
  } });
  expect(response.ok()).toBeTruthy();
  const { business, user, accessToken } = (await response.json()).data;
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Ringkasan usaha" })).toBeVisible();
  return { key: "billku:expense-attempt:" + business.id + ":" + user.id, business: business.id, user: user.id,
    headers: { Authorization: "Bearer " + accessToken } };
}

test("review center checks only this owner and shop, performs reads and opens the retained expense", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { key, headers, business, user } = await owner(page);
  const saved = expense();
  const response = await page.request.post("/api/v1/expenses", { headers, data: {
    ...saved.form, amount: saved.amount, currencyCode: saved.currencyCode, idempotencyKey: saved.idempotencyKey,
  } });
  expect(response.ok()).toBeTruthy();
  const invoice = randomUUID();
  await page.evaluate(({ key, saved, user, business, invoice }) => {
    const scope = "credit-note:" + business + ":" + user + ":";
    localStorage.setItem(key, JSON.stringify(saved));
    localStorage.setItem("billku:expense-attempt:another:" + user, JSON.stringify(saved));
    localStorage.setItem("billku:expense-attempt:" + business + ":another", JSON.stringify(saved));
    localStorage.setItem(scope + "corrupt", "{");
    sessionStorage.setItem(scope + invoice, JSON.stringify({
      action: "apply", noteId: invoice, number: "CN-001", amount: 3000,
    }));
    localStorage.setItem("billku:payment:v2:" + user + ":" + business + ":" + invoice, JSON.stringify({
      invoiceNumber: "INV-01", currency: "IDR", digits: 0, amount: 5000, date: saved.form.date, method: "cash",
      note: "", cashAccountId: "", idempotencyKey: saved.idempotencyKey,
    }));
  }, { key, saved, user, business, invoice });
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() !== "GET" && /\/api\/v1\/(expenses|invoices|credit-notes)/.test(request.url())) writes.push(request.method());
  });
  await page.route("**/payments/attempts/*", route => route.fulfill({ json: { data: { state: "missing" } } }));
  await page.route("**/credit-notes/" + invoice, route => route.abort());
  await page.reload();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await expect(center.getByRole("link")).toHaveCount(3);
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  await expect(center).toContainText("Belum ditemukan");
  await expect(center).toContainText("Gagal diperiksa");
  expect(await center.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await center.getByRole("link", { name: /Pengeluaran/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Penyimpanan belum terkonfirmasi");
  await dialog.getByRole("button", { name: /Periksa/ }).click();
  await expect(dialog).toBeHidden();
  await page.goto("/dashboard");
  await expect(center.getByRole("link")).toHaveCount(2);
  await expect(center.getByRole("link", { name: /Pengeluaran/ })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("a pending drawer correction blocks closing and can be checked without reposting it", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { business, user, headers } = await owner(page);
  async function post(path: string, data: object) {
    const response = await page.request.post("/api/v1/" + path, { headers, data });
    expect(response.ok(), path).toBeTruthy();
    return (await response.json()).data;
  }
  const drawer = await post("reports/opening-balances", { requestId: randomUUID(), amount: 250000, date,
    account: "Kas laci", currencyCode: "IDR", kind: "cash" });
  const shift = await post("pos/sessions/open", { drawerAccountId: drawer.id, openingCash: 250000 });
  const path = "pos/sessions/" + shift.id + "/drawer";
  const row = await post(path, { kind: "expense", amount: 150000, reason: "Kurir", expectedVersion: shift.shiftVersion, requestId: randomUUID() });
  const action = { action: "correct", amount: 15000, description: "Kurir", revision: 0 };
  const change = path + "/" + row.id + "/change";
  const preview = await post(change + "/preview", action);
  const body = { ...action, reviewVersion: preview.reviewVersion, reason: "Alasan rahasia", requestId: randomUUID() };
  await post(change, body);
  const key = "pos-drawer-change:" + business + ":" + user;
  const stored = JSON.stringify({ sessionId: shift.id, movementId: row.id, currencyCode: "IDR", currencyMinorUnit: 0, kind: "expense", body });
  await page.evaluate(({ key, stored }) => localStorage.setItem(key, stored), { key, stored });
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1 transaksi di peramban ini");
  await expect(dialog.getByRole("button", { name: "Kunci " + month, exact: true })).toBeDisabled();
  await dialog.getByRole("link", { name: "Buka Ringkasan" }).click();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await expect(center).toContainText("Koreksi mutasi laci");
  await expect(center).not.toContainText(body.reason);
  const methods: string[] = [];
  page.on("request", r => { if (r.url().includes(path)) methods.push(r.method()); });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  expect(methods).toEqual(["GET"]);
});

test("pending register changes warn before closing and check receipt history without replaying the change", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { business, user, headers } = await owner(page);
  async function post(path: string, data: object) {
    const response = await page.request.post("/api/v1/pos/" + path, { headers, data });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).data;
  }
  const shift = await post("sessions/open", { openingCash: 0 });
  const sale = await post("sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "cash", cashReceived: 10000,
    items: [{ productName: "Kopi", qty: 1, unitPrice: 10000 }],
  });
  const path = "transactions/" + sale.id + "/adjustments";
  const { reviewVersion } = await post(path + "/preview", { mode: "void" });
  const body = { mode: "void", reason: "Catatan privat kasir", requestId: randomUUID(), reviewVersion };
  await post(path, body);
  const key = "pos-change:" + business + ":" + user;
  const stored = JSON.stringify({ saleId: sale.id, receiptNumber: sale.receiptNumber, body });
  await page.evaluate(({ key, stored }) => {
    localStorage.setItem(key, stored);
    localStorage.setItem(key + "-other", stored);
  }, { key, stored });
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1 transaksi di peramban ini");
  await expect(dialog.getByRole("button", { name: "Kunci " + month, exact: true })).toBeDisabled();
  await dialog.getByRole("link", { name: "Buka Ringkasan" }).click();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  const link = center.getByRole("link", { name: /Perubahan struk kasir/ });
  await expect(link).toContainText(sale.receiptNumber);
  await expect(center).not.toContainText(body.reason);
  const methods: string[] = [];
  page.on("request", request => { if (request.url().endsWith(path)) methods.push(request.method()); });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(link).toContainText("Sudah tersimpan");
  expect(methods).toEqual(["GET"]);
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(stored);
  await link.click();
  await expect(page.getByRole("button", { name: /Periksa perubahan/ })).toBeVisible();
});

test("unresolved imports from this business stay in month-end review without disclosing statement data", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { business, user } = await owner(page);
  await page.evaluate(({ business, user }) => {
    localStorage.setItem("bank-import-csv:" + business + ":" + user, "{private bank row");
    sessionStorage.setItem("bank-import:" + business + ":" + user, "{reason private");
    localStorage.setItem("bank-import-csv:another:" + user, "{");
    localStorage.setItem("bank-import:" + business + ":another", "{");
  }, { business, user });
  const posts: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/bank-reconciliation/")) posts.push(r.url());
  });
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 transaksi di peramban ini");
  await expect(dialog.getByRole("button", { name: "Kunci " + month, exact: true })).toBeDisabled();
  await dialog.getByRole("link", { name: "Buka Ringkasan" }).click();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await expect(center.getByRole("link")).toHaveCount(2);
  await expect(center.getByRole("link", { name: /Impor mutasi bank/ })).toHaveAttribute("href", /review=import$/);
  await expect(center.getByRole("link", { name: /Perubahan impor mutasi/ })).toHaveAttribute("href", /review=import-change$/);
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center.getByText("Gagal diperiksa", { exact: true })).toHaveCount(2);
  await expect(center).not.toContainText("private");
  expect(posts).toEqual([]);
});

test("damaged settlement references stay local, block silent replacement and only affect their owner", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { business, user } = await owner(page);
  const key = "pos-bank:" + business + ":" + user;
  await page.evaluate(({ key, business, user }) => {
    localStorage.setItem(key, "{unauthorized private note");
    localStorage.setItem("pos-bank:another:" + user, "{");
    localStorage.setItem("pos-bank:" + business + ":another", "{");
  }, { key, business, user });
  const posts: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/bank-reconciliation/")) posts.push(r.url());
  });
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1 transaksi di peramban ini");
  await expect(dialog.getByRole("button", { name: "Kunci " + month, exact: true })).toBeDisabled();
  await dialog.getByRole("link", { name: "Buka Ringkasan" }).click();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await expect(center.getByRole("link")).toHaveCount(1);
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Gagal diperiksa");
  await expect(center).not.toContainText("private note");
  await center.getByRole("link", { name: /Pencairan kasir/ }).click();
  const discard = page.getByRole("button", { name: "Hapus referensi rusak" });
  await expect(discard).toBeVisible();
  await expect(page.getByRole("button", { name: "Kirim ulang", exact: true })).toHaveCount(0);
  await discard.click();
  await expect(discard).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBeNull();
  expect(await page.evaluate(user => localStorage.getItem("pos-bank:another:" + user), user)).toBe("{");
  expect(posts).toEqual([]);
});

test("month close reviews pending local attempts through WIB month and resets consent on cross-tab replacement", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { key } = await owner(page);
  const other = await context.newPage();
  await other.goto("/dashboard");
  const set = (value: ReturnType<typeof expense>) => other.evaluate(({ key, value }) =>
    localStorage.setItem(key, JSON.stringify(value)), { key, value });
  await set(expense(wib.toISOString().slice(0, 7) + "-01"));
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const lock = dialog.getByRole("button", { name: "Kunci " + month, exact: true });
  await expect(lock).toBeEnabled();
  await set(expense());
  await expect(dialog).toContainText("1 transaksi di peramban ini");
  await expect(lock).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await expect(lock).toBeEnabled();
  await set(expense());
  await expect(lock).toBeDisabled();
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByRole("link", { name: "Buka Ringkasan" }).click();
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await expect(center.getByRole("link", { name: /Pengeluaran/ })).toBeVisible();
  await other.evaluate(key => localStorage.removeItem(key), key);
  await expect(center).toHaveCount(0);
});
