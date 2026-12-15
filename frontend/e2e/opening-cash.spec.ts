import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

const endpoint = "reports/opening-balances";
const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);

async function setup(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Opening-BillKu-test", businessName: "Toko Saldo",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  return async (path: string, data?: object) => {
    const res = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  };
}

test("mobile bank opening survives lost replies, separates imported money and records a correction",
  async ({ page, baseURL }) => {
    const api = await setup(page, baseURL!, "id");
    const date = day(-1);
    await api("bank-reconciliation/import", { account: "Bank Utama",
      mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain", defaultCurrency: "IDR", includeOutgoing: true,
        columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
      csv: [
      "date,reference,description,amount,currency", day(-2) + ",OLD,Earlier,50000,IDR",
      date + ",IN,Transfer,300000,IDR", date + ",OUT,Debit,-100000,IDR",
    ].join("\n") });
    await api("expenses", { idempotencyKey: randomUUID(), categoryType: "operational",
      description: "Transportasi", date, amount: 2000000, currencyCode: "IDR" });
    await page.goto("/dashboard/reports/balance-sheet");
    const dialog = page.getByRole("dialog");
    const open = page.getByRole("button", { name: "Saldo awal kas dan bank" });
    const save = dialog.getByRole("button", { name: "Simpan saldo" });
    const account = dialog.getByRole("region", { name: "Bank Utama" });
    await open.click();
    await dialog.getByRole("button", { name: "Tambah saldo awal" }).click();
    await dialog.getByLabel("Jenis akun").selectOption("bank");
    await dialog.getByLabel("Nama kas atau rekening").fill("Bank Utama");
    await expect(dialog.getByLabel("Tanggal awal")).toHaveValue(day());
    await dialog.getByLabel("Tanggal awal").fill(day(1));
    await dialog.getByLabel("Nominal saldo awal").fill("10000000");
    await expect(save).toBeDisabled();
    await dialog.getByLabel("Tanggal awal").fill(date);
    await expect(save).toBeInViewport({ ratio: 1 });

    let original: object | undefined;
    await page.route("**/api/v1/" + endpoint, async route => {
      original = route.request().postDataJSON();
      const res = await route.fetch();
      expect(res.ok()).toBe(true);
      await res.dispose();
      await route.abort("connectionreset");
    }, { times: 1 });
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
    await page.reload();
    const retry = "Periksa penyimpanan saldo";
    await page.getByRole("button", { name: retry }).click();
    const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(endpoint));
    await dialog.getByRole("button", { name: retry }).click();
    expect((await request).postDataJSON()).toEqual(original);
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('[data-slot="card"]').filter({ hasText: "Kas & Bank" }).first()).toContainText(/8\.000\.000/);
    await open.click();
    await expect(account).toContainText("2 mutasi diimpor");
    await expect(account).toContainText("2 belum dicocokkan");
    await expect(account).toContainText(/10\.200\.000/);
    await dialog.getByLabel("Total kas dan bank aktual").fill("8000000");
    await expect(dialog.getByText("Saldo cocok", { exact: true })).toBeVisible();
    await account.getByLabel("Saldo rekening aktual").fill("10200100");
    await expect(account.getByRole("status")).toContainText(/Selisih aktual.*100/);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await account.getByRole("button", { name: "Koreksi" }).click();
    await dialog.getByLabel("Nominal saldo awal").fill("9000000");
    const correct = dialog.getByRole("button", { name: "Simpan koreksi" });
    await expect(correct).toBeDisabled();
    await dialog.getByLabel("Alasan koreksi").fill("Cocokkan dengan rekening koran");
    await correct.click();
    await expect(dialog).not.toBeVisible();
    await open.click();
    await account.getByText("Riwayat saldo").click();
    await expect(account.getByText("Cocokkan dengan rekening koran")).toBeVisible();
    const result = await api(endpoint + "?currencyCode=IDR");
    expect(result.accounts).toHaveLength(1);
    expect(result.cash).toBe(7000000);
    expect(result.accounts[0].statement).toMatchObject({ balance: 9200000, count: 2 });
  });

test("cash openings respect currency precision and reject a stale edit on mobile", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "en");
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("combobox").selectOption("USD");
  const open = page.getByRole("button", { name: "Cash and bank opening balances" });
  const dialog = page.getByRole("dialog");
  await open.click();
  await dialog.getByRole("button", { name: "Add opening balance" }).click();
  await dialog.getByLabel("Cash or bank account name").fill("Drawer");
  const amount = dialog.getByLabel("Opening amount (USD)");
  const save = dialog.getByRole("button", { name: "Save balance" });
  await amount.fill("120.005");
  await expect(save).toBeDisabled();
  await amount.fill("120.05");
  await save.click();
  await expect(dialog).not.toBeVisible();
  await open.click();
  await dialog.getByLabel("Actual cash and bank total").fill("120,05");
  await expect(dialog.getByText("Balances match")).toBeVisible();
  const [entry] = (await api(endpoint + "?currencyCode=USD")).accounts;
  expect(entry).toMatchObject({ account: "Drawer", amount: 12005, kind: "cash" });
  expect((await api(endpoint + "?currencyCode=IDR")).accounts).toHaveLength(0);
  await dialog.getByRole("button", { name: "Correct" }).click();
  await expect(amount).toHaveValue("120.05");
  await api(endpoint, { id: entry.id, expectedVersion: entry.version, requestId: randomUUID(), date: entry.date,
    account: "Drawer", kind: "cash", currencyCode: "USD", amount: 12006, reason: "Another device" });
  await amount.fill("121");
  await dialog.getByLabel("Reason for correction").fill("Counted twice");
  await dialog.getByRole("button", { name: "Save correction" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Reload");
  await dialog.getByRole("button", { name: "Reload" }).click();
  await expect(dialog.getByRole("region", { name: "Drawer" })).toContainText(/120,06/);
  expect((await api(endpoint + "?currencyCode=USD")).cash).toBe(12006);
});
