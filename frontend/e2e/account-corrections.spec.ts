import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);
const endpoint = "reports/cash-accounts/correction";

async function setup(page: Page, baseURL: string, english = false) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: english ? "en" : "id", url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Correction-BillKu-test", businessName: "Kedai Bunga",
  } });
  expect(signup.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { headers, method: data ? "POST" : "GET", data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const opening = async (account: string, amount: number, date = day(-2)) => (await api("reports/opening-balances", {
    requestId: randomUUID(), kind: "bank", currencyCode: "IDR", account, date, amount,
  })).id;
  const sourceId = await opening("Bank Melati", 500000);
  const cashAccountId = await opening("Bank Mawar", 100000);
  const expense = (account: string, amount: number) => api("expenses", {
    idempotencyKey: randomUUID(), categoryType: "operational", description: "Kurir", date: day(-1),
    amount, currencyCode: "IDR", cashAccountId: account,
  });
  const { id } = await expense(sourceId, 75000);
  const book = () => api("reports/opening-balances?currencyCode=IDR");
  const dialog = page.getByRole("dialog");
  const source = dialog.getByRole("region", { name: "Bank Melati" });
  async function open() {
    await page.goto("/dashboard/reports/balance-sheet");
    await page.getByRole("button", { name: english ? /Cash book/ : /Buku kas/ }).click();
    await source.getByText(english ? /Transaction history/ : /Riwayat transaksi/).click();
  }
  return { api, id, sourceId, cashAccountId, book, opening, expense, dialog, source, open };
}

test("mobile account correction shows both balances and survives a lost reply and reload once", async ({ page, baseURL }) => {
  const { id, sourceId, cashAccountId, book, opening, dialog, source, open } = await setup(page, baseURL!);
  await opening("Belum aktif", 0, day());
  await open();
  await source.getByRole("button", { name: "Koreksi rekening" }).click();
  const target = dialog.getByLabel("Rekening baru");
  await expect(target.locator("option")).toHaveCount(2);
  await target.selectOption(cashAccountId);
  const reason = "Pembayaran keluar dari Bank Mawar";
  await dialog.getByLabel("Alasan koreksi").fill("   ");
  const review = dialog.getByRole("button", { name: "Tinjau koreksi" });
  await expect(review).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill(reason);
  const preview = page.waitForRequest("**/api/v1/" + endpoint + "/preview");
  await review.click();
  const query = (await preview).postDataJSON();
  expect(query).toEqual({ kind: "expense", id, sourceId, cashAccountId });
  await expect(dialog.locator("dd").first()).toHaveText(/425\.000.*500\.000/);
  await expect(dialog.locator("dd").last()).toHaveText(/100\.000.*25\.000/);
  await expect(dialog).toContainText(reason);
  const save = dialog.getByRole("button", { name: "Simpan koreksi" });
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await book()).toMatchObject({ cash: 525000, corrections: [] });

  let original: unknown;
  await page.route("**/api/v1/" + endpoint, async route => {
    original = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  expect(original).toEqual({ ...query, reason, reviewVersion: expect.any(String), requestId: expect.any(String) });
  await page.reload();
  const retry = "Periksa koreksi rekening";
  await page.getByRole("button", { name: retry }).click();
  await expect(dialog).toContainText(reason);
  const replay = page.waitForRequest("**/api/v1/" + endpoint);
  await dialog.getByRole("button", { name: retry }).click();
  expect((await replay).postDataJSON()).toEqual(original);
  await expect(source).toContainText(/500\.000/);
  await expect(dialog.getByRole("region", { name: "Bank Mawar" })).toContainText(/25\.000/);
  await dialog.getByText("Riwayat koreksi rekening (1)").click();
  await expect(dialog.getByText(reason, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Bank Melati → Bank Mawar/)).toBeVisible();
  expect(await book()).toMatchObject({ cash: 525000, difference: 0, corrections: [{ id, amount: -75000, reason }],
    accounts: expect.arrayContaining([
      expect.objectContaining({ id: sourceId, book: expect.objectContaining({ balance: 500000, entries: [] }) }),
      expect.objectContaining({ id: cashAccountId, book: expect.objectContaining({ balance: 25000 }) }),
    ]) });
});

test("an outdated account correction requires new balances before another attempt", async ({ page, baseURL }) => {
  const { expense, cashAccountId, source, dialog, book, open } = await setup(page, baseURL!, true);
  await open();
  await source.getByRole("button", { name: "Correct account" }).click();
  await dialog.getByLabel("New account").selectOption(cashAccountId);
  await dialog.getByLabel("Reason for correction").fill("Account on receipt");
  await dialog.getByRole("button", { name: "Review correction" }).click();
  const save = dialog.getByRole("button", { name: "Save correction" });
  await expect(save).toBeVisible();
  await expense(cashAccountId, 10000);
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Reload");
  await dialog.getByRole("button", { name: "Reload" }).click();
  await expect(source).toContainText(/425\.000/);
  expect(await book()).toMatchObject({ cash: 515000, corrections: [] });
});

test("a matched expense must be unlinked before changing accounts", async ({ page, baseURL }) => {
  const { id, source, api, open } = await setup(page, baseURL!);
  await api("bank-reconciliation/import", {
    account: "Bank Melati", mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain",
      defaultCurrency: "IDR", includeOutgoing: true,
      columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
    csv: "date,reference,description,amount,currency\n" + day(-1) + ",REF-1,Kurir,-75000,IDR",
  });
  const [entry] = await api("bank-reconciliation");
  await api("bank-reconciliation/" + entry.id + "/record", { kind: "expense", id, expectedVersion: entry.version });
  await open();
  await expect(source).toContainText("Lepas pencocokan mutasi bank");
  await expect(source.getByRole("button", { name: "Koreksi rekening" })).toHaveCount(0);
});
