import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);

async function setup(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Cash-BillKu-test", businessName: "Kedai Saldo",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const res = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const opening = (kind: string, account: string, currencyCode = "IDR") => api("reports/opening-balances",
    { requestId: randomUUID(), kind, account, currencyCode, amount: 100000, date: day(-1) });
  const bank = await opening("bank", "Bank Usaha");
  const cash = await opening("cash", "Laci Toko");
  await opening("bank", "Rekening dolar", "USD");
  return { api, bank, cash };
}

async function saveWithoutReply(page: Page, path: string, save: () => Promise<void>) {
  await page.route("**/api/v1/" + path, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  const lost = page.waitForEvent("requestfailed", req => req.url().endsWith("/" + path) && req.method() === "POST");
  await save();
  await lost;
  await page.reload();
}

test("a mobile installment keeps the selected bank account when the response is lost", async ({ page, baseURL }) => {
  const { api, bank, cash } = await setup(page, baseURL!);
  const customer = await api("customers", { name: "Toko A" });
  const invoice = await api("invoices", { customerId: customer.id, issueDate: day(-2), dueDate: day(), taxEnabled: false,
    items: [{ description: "Pesanan", qty: 1, unitPrice: 500000 }] });
  const path = "invoices/" + invoice.id;
  await api(path + "/status", { status: "sent" }, "PATCH");
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  const account = page.getByRole("combobox", { name: "Rekening penerima" });
  const amount = page.locator("#amount");
  const save = page.getByRole("button", { name: "Simpan Pembayaran" });
  await expect(account).toHaveValue("");
  await expect(account.locator("option")).toHaveCount(3);
  await page.locator("#paymentDate").fill(day(-2));
  await expect(account.locator(`option[value="${bank.id}"]`)).toBeDisabled();
  await page.locator("#paymentDate").fill(day());
  await account.selectOption(bank.id);
  await amount.fill("75000");
  await saveWithoutReply(page, path + "/payments", () => save.click());
  await expect(save).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
  expect(await api(path + "/payments")).toHaveLength(1);
  expect(await api("reports/opening-balances?currencyCode=IDR")).toMatchObject({
    cash: 275000, accounts: expect.arrayContaining([
      expect.objectContaining({ id: bank.id, book: expect.objectContaining({ balance: 175000 }) }),
      expect.objectContaining({ id: cash.id, book: expect.objectContaining({ balance: 100000 }) }),
    ]),
  });
});

test("cash expense shows the shortfall, rechecks competing withdrawals and keeps the form open", async ({ page, baseURL }) => {
  const { api, cash, bank } = await setup(page, baseURL!);
  await page.goto("/dashboard/expenses");
  await page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first().click();
  const form = page.getByRole("dialog");
  await form.locator("#expense-description").fill("Kertas");
  const amount = form.locator("#expense-amount");
  await amount.fill("110000");
  const source = form.getByRole("combobox", { name: "Rekening sumber" });
  await source.selectOption(cash.id);
  const save = form.getByRole("button", { name: "Simpan", exact: true });
  await expect(form).toContainText(/Kas tersedia.*100\.000.*Kurang.*10\.000/);
  await expect(save).toBeDisabled();
  await source.selectOption(bank.id);
  await expect(save).toBeEnabled();
  await source.selectOption(cash.id);
  await amount.fill("90000");
  await expect(form).toContainText(/Sisa kas.*10\.000/);
  await api("expenses", { categoryType: "other", description: "Biaya lain", date: day(), amount: 30000,
    cashAccountId: cash.id, currencyCode: "IDR", idempotencyKey: randomUUID() });
  await save.click();
  await expect(form).toContainText(/Kas tersedia.*70\.000.*Kurang.*20\.000/);
  await expect(form.locator("#expense-description")).toHaveValue("Kertas");
  await amount.fill("70000");
  await expect(form).toContainText(/Sisa kas.*Rp\s*0/);
  await save.click();
  await expect(form).not.toBeVisible();
  expect(await api("reports/cash-counts/" + cash.id + "/available")).toMatchObject({ available: 0 });
});

test("a cash expense survives reload and retry even if the account list is unavailable", async ({ page, baseURL }) => {
  const { api, cash } = await setup(page, baseURL!);
  await page.goto("/dashboard/expenses");
  await page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first().click();
  const form = page.getByRole("dialog");
  const source = form.getByRole("combobox", { name: "Rekening sumber" });
  await form.locator("#expense-description").fill("Bayar kurir");
  await form.locator("#expense-amount").fill("25000");
  await source.selectOption(cash.id);
  const save = form.getByRole("button", { name: "Simpan", exact: true });
  await expect(save).toBeInViewport({ ratio: 1 });
  await page.route("**/api/v1/reports/cash-accounts?*", route => route.abort());
  await saveWithoutReply(page, "expenses", () => save.click());
  await expect(source).toHaveValue(cash.id);
  await expect(source).toBeDisabled();
  await form.getByRole("button", { name: "Periksa penyimpanan" }).click();
  await expect(form).toBeHidden();
  expect(await api("expenses?currencyCode=IDR")).toHaveLength(1);
  expect(await api("reports/opening-balances?currencyCode=IDR")).toMatchObject({
    cash: 175000, accounts: expect.arrayContaining([
      expect.objectContaining({ id: cash.id, book: expect.objectContaining({ balance: 75000 }) }),
    ]),
  });
});
