import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

type Invoice = { id: string; invoiceNumber: string };
type Use = {
  id: string; proofNumber: string; amount: number; method: string | null; date: string;
  cashAccountId?: string | null;
  receiptPublicId: string | null; targetInvoiceId: string | null; reversal?: { action: string };
};
const date = "2026-01-15";

async function shop(page: Page, baseURL: string, currencyCode = "IDR") {
  const usd = currencyCode === "USD";
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: usd ? "en" : "id", url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Balance-change-test", businessName: "Toko Pelangi",
  } });
  expect(registered.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function post(path: string, data: object) {
    const result = await page.request.post("/api/v1" + path, { headers, data });
    expect(result.ok(), path).toBeTruthy();
    return (await result.json()).data;
  }
  async function get(path: string) {
    const result = await page.request.get("/api/v1" + path, { headers });
    expect(result.ok(), path).toBeTruthy();
    return (await result.json()).data;
  }
  const customer = await post("/customers", { name: "Dina" });
  async function issue(unitPrice: number): Promise<Invoice> {
    const invoice = await post("/invoices", {
      customerId: customer.id, currencyCode, issueDate: "2026-01-01", dueDate: "2026-01-31", taxEnabled: false,
      items: [{ description: "Buku", qty: 1, unitPrice }],
    });
    const sent = await page.request.patch("/api/v1/invoices/" + invoice.id + "/status", { headers, data: { status: "sent" } });
    expect(sent.ok()).toBeTruthy();
    return invoice;
  }
  const total = usd ? 10000 : 1000000;
  const source = await issue(total);
  await post("/invoices/" + source.id + "/payments", { amount: usd ? 14000 : 1400000, date, method: "transfer",
    idempotencyKey: randomUUID(), saveExcess: true, expectedRemaining: total });
  const path = "/customer-balances/" + source.id;
  async function use(amount: number, target?: Invoice): Promise<Use> {
    const body = { date, amount, requestId: randomUUID(), reason: "Awal",
      ...(target ? { kind: "apply", targetInvoiceId: target.id } : { kind: "refund", method: "cash" }) };
    const preview = await post(path + "/preview", body);
    return post(path, { ...body, reviewVersion: preview.reviewVersion, ...(!target && { confirmed: true }) });
  }
  async function current(): Promise<{ available: number; history: Use[] }> {
    return (await get("/customer-balances")).find((row: { invoiceId: string }) => row.invoiceId === source.id);
  }
  const summary = (invoice: Invoice) => get("/invoices/" + invoice.id + "/payments/summary");
  const visit = () => page.goto("/dashboard/payments/customer-balances?source=" + source.id);
  const article = page.getByRole("article", { name: source.invoiceNumber });
  const dialog = page.getByRole("dialog");
  const history = article.locator("summary");
  const record = (proof: string) => article.getByRole("listitem").filter({ has: page.locator("p").filter({ hasText: proof }).first() });
  return { issue, use, current, summary, visit, article, history, record, dialog, path, post, get };
}

test("mobile customer refund after tab closure reads the original proof and uses the reviewed account once", async ({ page, context, baseURL }) => {
  const { post, get, visit, dialog, current, article, path } = await shop(page, baseURL!);
  const account = await post("/reports/opening-balances", { requestId: randomUUID(), kind: "bank", account: "Bank usaha",
    date, currencyCode: "IDR", amount: 500000 });
  await visit();
  await article.getByRole("button", { name: "Catat pengembalian" }).click();
  await dialog.getByLabel("Nominal (IDR)").fill("150000");
  await dialog.getByLabel("Alasan").fill("Dana sudah kembali");
  const choice = dialog.getByRole("combobox", { name: "Rekening sumber" });
  await choice.selectOption(account.id);
  const preview = page.waitForRequest("**/api/v1" + path + "/preview");
  await dialog.getByRole("button", { name: "Tinjau transaksi" }).click();
  expect((await preview).postDataJSON()).toMatchObject({ cashAccountId: account.id });
  await expect(choice).toBeDisabled();
  await expect(choice).toHaveValue(account.id);
  await dialog.getByRole("checkbox").check();
  const endpoint = "**/api/v1" + path;
  let original: unknown;
  await page.route(endpoint, async route => {
    original = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Simpan pengembalian" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil belum diketahui");
  expect(original).toMatchObject({ cashAccountId: account.id });
  await page.close();
  const next = await context.newPage();
  const checks: string[] = [];
  next.on("request", r => { if (r.url().includes("/api/v1/customer-balances/")) checks.push(r.method()); });
  await next.goto("/dashboard");
  const review = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await review.getByRole("button", { name: "Periksa semua" }).click();
  await expect(review).toContainText("Sudah tersimpan");
  await review.getByRole("link", { name: /Saldo pelanggan/ }).click();
  const recovered = next.getByRole("dialog");
  await expect(recovered).toContainText(/150\.000/);
  await recovered.getByRole("button", { name: "Periksa hasil" }).click();
  await expect(recovered.getByRole("status")).toContainText("Transaksi tersimpan");
  expect(checks).toContain("GET");
  expect(checks.every(m => m === "GET")).toBeTruthy();
  const result = await current();
  expect(result.available).toBe(250000);
  expect(result.history).toHaveLength(1);
  await expect(recovered).toContainText(result.history[0].proofNumber);
  expect(await get("/reports/opening-balances?currencyCode=IDR")).toMatchObject({
    accounts: [{ id: account.id, book: { balance: 350000 } }],
  });
});

test("mobile refund correction moves the whole payment to cash and recovers without double posting", async ({ page, baseURL }) => {
  const { post, get, visit, dialog, current, article, history, path } = await shop(page, baseURL!);
  const opening = (kind: string, account: string, amount: number) => post("/reports/opening-balances",
    { requestId: randomUUID(), kind, account, amount, date, currencyCode: "IDR" });
  const bank = await opening("bank", "Bank usaha", 500000);
  const drawer = await opening("cash", "Kas toko", 180000);
  const refund = { kind: "refund", method: "transfer", requestId: randomUUID(), date, amount: 100000,
    cashAccountId: bank.id, reason: "Lunas" };
  const { reviewVersion } = await post(path + "/preview", refund);
  const original = await post(path, { ...refund, reviewVersion, confirmed: true });
  await visit();
  await history.click();
  await article.getByRole("button", { name: "Koreksi" }).click();
  const choice = dialog.getByRole("combobox", { name: "Rekening sumber" });
  await expect(choice).toHaveValue(bank.id);
  await dialog.getByRole("combobox").filter({ has: page.locator("option[value=cash]") }).selectOption("cash");
  await dialog.getByLabel("Alasan perubahan").fill("Dikembalikan langsung dari laci");
  const preview = dialog.getByRole("button", { name: "Tinjau transaksi" });
  await expect(preview).toBeDisabled();
  await choice.selectOption(drawer.id);
  await preview.click();
  await expect(dialog.locator("dl")).toContainText(/Bank usaha.*400\.000.*500\.000/);
  await expect(dialog.locator("dl")).toContainText(/Kas toko.*180\.000.*80\.000/);
  await dialog.getByRole("checkbox").check();
  const endpoint = "/api/v1" + path + "/uses/" + original.id + "/change";
  const attempts: unknown[] = [];
  page.on("request", request => { if (request.url().endsWith(endpoint)) attempts.push(request.postDataJSON()); });
  await page.route("**" + endpoint, async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBeTruthy();
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Simpan koreksi" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil belum diketahui");
  await page.reload();
  await expect(choice).toHaveValue(drawer.id);
  await dialog.getByRole("button", { name: "Periksa hasil" }).click();
  await expect(dialog.getByRole("status")).toContainText(original.proofNumber);
  expect(attempts).toMatchObject([{ method: "cash", cashAccountId: drawer.id, amount: 100000 }]);
  const result = await current();
  expect(result.available).toBe(300000);
  expect(result.history.filter(row => !row.reversal)).toMatchObject([{ method: "cash", cashAccountId: drawer.id }]);
  expect((await get("/reports/opening-balances?currencyCode=IDR")).accounts).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: bank.id, book: expect.objectContaining({ balance: 500000 }) }),
    expect.objectContaining({ id: drawer.id, book: expect.objectContaining({ balance: 80000 }) }),
  ]));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("a missing balance use waits for explicit retry and a failed check cannot discard it", async ({ page, baseURL }) => {
  const { issue, visit, article, dialog, current, summary, path } = await shop(page, baseURL!);
  const invoice = await issue(400000);
  await visit();
  await article.getByRole("button", { name: "Pakai untuk faktur" }).click();
  await dialog.getByLabel("Faktur tujuan").selectOption(invoice.id);
  await dialog.getByLabel("Nominal (IDR)").fill("400000");
  await dialog.getByLabel("Alasan").fill("Saldo bulan lalu");
  await dialog.getByRole("button", { name: "Tinjau transaksi" }).click();
  const attempts: unknown[] = [];
  page.on("request", req => { if (req.url().endsWith("/api/v1" + path)) attempts.push(req.postDataJSON()); });
  await page.route("**/api/v1" + path, r => r.abort("connectionreset"), { times: 1 });
  await dialog.getByRole("button", { name: "Gunakan saldo" }).click();
  const check = dialog.getByRole("button", { name: "Periksa hasil" });
  const resend = dialog.getByRole("button", { name: "Kirim ulang" });
  await check.click();
  await expect(resend).toBeEnabled();
  await page.route("**/api/v1/customer-balances/requests/**", r => r.abort("connectionreset"), { times: 1 });
  page.once("dialog", d => d.accept());
  await dialog.getByRole("button", { name: "Buang draf" }).click();
  await expect(check).toBeEnabled();
  await page.reload();
  await check.click();
  expect((await current()).available).toBe(400000);
  expect(attempts).toHaveLength(1);
  await resend.click();
  await expect(dialog.getByRole("link", { name: "Buka kuitansi" })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect((await current()).available).toBe(0);
  expect(await summary(invoice)).toMatchObject({ remaining: 0, paymentCount: 1 });
});

test("mobile balance corrections move a fully spent credit once after a dropped response and cancel the replacement", async ({ page, context, baseURL }) => {
  const { issue, use, current, summary, visit, article, history, record, dialog, path } = await shop(page, baseURL!);
  const old = await issue(400000);
  const next = await issue(500000);
  const original = await use(400000, old);
  await visit();
  await history.click();
  await record(original.proofNumber).getByRole("button", { name: "Koreksi" }).click();
  const target = dialog.getByLabel("Faktur tujuan");
  await expect(target).toHaveValue(old.id);
  await target.selectOption(next.id);
  const preview = dialog.getByRole("button", { name: "Tinjau transaksi" });
  await expect(preview).toBeDisabled();
  await dialog.getByLabel("Alasan perubahan").fill("Salah pilih faktur");
  await preview.click();
  await expect(dialog.locator("dl")).toContainText(old.invoiceNumber);
  await expect(dialog.locator("dl")).toContainText(next.invoiceNumber);
  await expect(dialog.locator("dl")).toContainText(/400\.000.*500\.000.*100\.000/);
  const save = dialog.getByRole("button", { name: "Simpan koreksi" });
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await context.setOffline(true);
  await expect(save).toBeDisabled();
  await context.setOffline(false);
  const endpoint = "/api/v1" + path + "/uses/" + original.id + "/change";
  const attempts: unknown[] = [];
  page.on("request", request => { if (request.url().endsWith(endpoint)) attempts.push(request.postDataJSON()); });
  await page.route("**" + endpoint, async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBeTruthy();
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil belum diketahui");
  await dialog.getByRole("button", { name: "Periksa hasil" }).click();
  await expect(dialog.getByRole("status")).toContainText(original.proofNumber);
  expect(attempts).toHaveLength(1);
  const after = await current();
  const active = after.history.filter(item => !item.reversal);
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ targetInvoiceId: next.id, amount: 400000, date });
  expect(after.available).toBe(0);
  expect(await summary(old)).toMatchObject({ remaining: 400000, paymentCount: 0 });
  expect(await summary(next)).toMatchObject({ remaining: 100000, paymentCount: 1 });
  expect((await (await page.request.get("/api/v1/receipts/public/" + original.receiptPublicId)).json()).data.status).toBe("cancelled");
  await expect(dialog.getByRole("link", { name: "Buka kuitansi" })).toHaveAttribute("href", "/r/" + active[0].receiptPublicId);
  await page.keyboard.press("Escape");
  await expect(history).toContainText("Riwayat (2)");
  await history.click();
  const archived = record(original.proofNumber);
  await expect(archived.getByRole("button")).toHaveCount(1);
  await archived.getByRole("button", { name: "Detail perubahan" }).click();
  await expect(dialog).toContainText("tidak berlaku");
  await expect(dialog.getByRole("link")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cetak bukti" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await article.getByRole("button", { name: "Batalkan" }).click();
  await dialog.getByLabel("Alasan perubahan").fill("Pelanggan meminta saldo disimpan");
  await preview.click();
  await expect(dialog.locator("dl")).toContainText(/100\.000.*500\.000/);
  await dialog.getByRole("checkbox").check();
  await page.route("**/api/v1" + path + "/uses/" + active[0].id + "/change", async route => {
    const saved = await route.fetch();
    expect(saved.ok()).toBeTruthy();
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Konfirmasi pembatalan" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil belum diketahui");
  await page.reload();
  await dialog.getByRole("button", { name: "Periksa hasil" }).click();
  await expect(page.getByText(/sudah dibatalkan/)).toContainText(active[0].proofNumber);
  expect((await current()).available).toBe(400000);
  expect(await summary(next)).toMatchObject({ remaining: 500000, paymentCount: 0 });
  await expect(history).toContainText("Riwayat (2)");
  await history.click();
  await expect(article.getByRole("button", { name: "Koreksi" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("balance corrections allow partial restoration on the same paid invoice", async ({ page, baseURL }) => {
  const { issue, use, current, summary, visit, history, article, dialog } = await shop(page, baseURL!);
  const target = await issue(400000);
  await use(400000, target);
  await visit();
  await history.click();
  await article.getByRole("button", { name: "Koreksi" }).click();
  await dialog.getByLabel("Alasan perubahan").fill("Koreksi nominal");
  const preview = dialog.getByRole("button", { name: "Tinjau transaksi" });
  await expect(preview).toBeDisabled();
  await dialog.getByLabel("Nominal (IDR)").fill("300000");
  await preview.click();
  await expect(dialog.locator("dt").filter({ hasText: target.invoiceNumber })).toHaveCount(1);
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Simpan koreksi" }).click();
  await expect(dialog.getByRole("button", { name: "Cetak bukti" })).toBeVisible();
  expect((await current()).available).toBe(100000);
  expect(await summary(target)).toMatchObject({ remaining: 100000, paymentCount: 1 });
});

test("balance corrections show the target's own excess being reduced before its debt reopens", async ({ page, baseURL }) => {
  const { issue, use, post, current, summary, visit, history, article, dialog } = await shop(page, baseURL!);
  const target = await issue(500000);
  await use(300000, target);
  await post("/invoices/" + target.id + "/payments", { amount: 300000, date: "2026-01-16", method: "cash",
    idempotencyKey: randomUUID(), saveExcess: true, expectedRemaining: 200000 });
  await visit();
  await history.click();
  await article.getByRole("button", { name: "Batalkan" }).click();
  await dialog.getByLabel("Alasan perubahan").fill("Penerimaan susulan");
  await dialog.getByRole("button", { name: "Tinjau transaksi" }).click();
  await expect(dialog.locator("dt").filter({ hasText: target.invoiceNumber })).toHaveCount(2);
  await expect(dialog.locator("dl")).toContainText(/100\.000.*400\.000.*100\.000.*Rp\s*0.*Rp\s*0.*200\.000/);
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Konfirmasi pembatalan" }).click();
  await expect(page.getByText(/sudah dibatalkan/)).toBeVisible();
  expect((await current()).available).toBe(400000);
  expect(await summary(target)).toMatchObject({ remaining: 200000, overpaid: 0, paymentCount: 1 });
});

test("balance corrections reject a stale USD refund preview and preserve its original date on retry", async ({ page, baseURL }) => {
  const { use, current, visit, history, record, dialog } = await shop(page, baseURL!, "USD");
  const original = await use(1530);
  await visit();
  for (const stale of [true, false]) {
    await history.click();
    await record(original.proofNumber).getByRole("button", { name: "Correct" }).click();
    await expect(dialog.getByLabel("Amount (USD)")).toHaveValue("15.30");
    await dialog.getByLabel("Amount (USD)").fill("12.45");
    await dialog.getByRole("combobox").selectOption("transfer");
    await dialog.getByLabel("Reason for change").fill("Corrected bank transfer");
    await dialog.getByRole("button", { name: "Review transaction" }).click();
    await expect(dialog.locator("dl")).toContainText(stale ? /24,70.*27,55/ : /23,50.*26,35/);
    if (stale) await use(120);
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "Save correction" }).click();
    if (stale) {
      await expect(dialog.getByRole("alert")).toContainText("Review the balance");
      await dialog.getByRole("button", { name: "Reload" }).click();
      await expect(history).toContainText("History (2)");
    }
  }
  await expect(dialog.getByRole("status")).toContainText(original.proofNumber);
  const updated = await current();
  expect(updated.available).toBe(2635);
  expect(updated.history.filter(item => !item.reversal)).toHaveLength(2);
  expect(updated.history).toContainEqual(expect.objectContaining({ amount: 1245, method: "transfer", date }));
  expect(updated.history).toContainEqual(expect.objectContaining({ id: original.id, reversal: expect.objectContaining({ action: "correct" }) }));
});
