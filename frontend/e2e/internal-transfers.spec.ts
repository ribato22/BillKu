import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

const endpoint = "reports/internal-transfers";
const balances = "reports/opening-balances";
const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);

async function setup(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Transfer-BillKu-test", businessName: "Toko Transfer",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  const api = async (path: string, data?: object) => {
    const res = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  };
  const account = async (name: string, amount: number, kind = "bank") => (await api(balances, {
    requestId: randomUUID(), date: day(-1), kind, account: name, amount, currencyCode: "IDR",
  })).id;
  const statement = async (name: string, entries: [string, number][]) => api("bank-reconciliation/import", {
    account: name, mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain", defaultCurrency: "IDR", includeOutgoing: true,
      columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
    csv: ["date,reference,description,amount,currency", ...entries.map(([ref, amount]) =>
      [day(), ref, "Transfer", amount, "IDR"].join(","))].join("\n"),
  });
  const open = async () => {
    await page.goto("/dashboard/reports/balance-sheet");
    await page.getByRole("button", { name: /Buku kas/ }).click();
    await page.getByRole("button", { name: "Transfer antar rekening" }).click();
    return page.getByRole("dialog");
  };
  return { api, account, statement, open };
}

test("mobile transfer to cash debits one fee even after a lost response and reload", async ({ page, baseURL }) => {
  const { api, account, open } = await setup(page, baseURL!);
  const sourceId = await account("Rekening Toko", 1000000);
  const targetId = await account("Laci", 0, "cash");
  const dialog = await open();
  await dialog.getByLabel("Rekening asal").selectOption(sourceId);
  await expect(dialog.getByLabel("Rekening tujuan").locator("option")).toHaveCount(2);
  await dialog.getByLabel("Rekening tujuan").selectOption(targetId);
  const next = dialog.getByRole("button", { name: "Tinjau transfer" });
  await dialog.getByLabel("Nominal transfer").fill("100000");
  await dialog.getByLabel("Biaya administrasi").fill("2500.01");
  await expect(next).toBeDisabled();
  await dialog.getByLabel("Biaya administrasi").fill("2500");
  await dialog.getByLabel("Tanggal transfer").fill(day(1));
  await expect(next).toBeDisabled();
  await dialog.getByLabel("Tanggal transfer").fill(day());
  await next.click();
  await expect(dialog).toContainText(/897\.500/);
  await expect(dialog).toContainText(/102\.500/);
  const confirm = dialog.getByRole("button", { name: "Konfirmasi transfer" });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await api(endpoint + "?currencyCode=IDR")).history).toHaveLength(0);

  let original: object | undefined;
  await page.route("**/api/v1/" + endpoint, async route => {
    original = route.request().postDataJSON();
    const res = await route.fetch();
    expect(res.ok()).toBe(true);
    await res.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  await page.reload();
  await page.getByRole("button", { name: "Periksa transfer" }).click();
  const retry = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(endpoint));
  await dialog.getByRole("button", { name: "Periksa transfer" }).click();
  expect((await retry).postDataJSON()).toEqual(original);
  await expect(dialog.getByRole("region", { name: "Rekening Toko" })).toContainText(/897\.500/);
  await expect(dialog.getByRole("region", { name: "Laci" })).toContainText(/100\.000/);
  expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: 997500, difference: 0 });
  expect((await api(endpoint + "?currencyCode=IDR")).history).toMatchObject([{ sourceId, targetId, amount: 100000, fee: 2500 }]);
});

test("owner picks the exact statement pair and links an existing transfer without creating another", async ({ page, baseURL }) => {
  const { api, account, statement, open } = await setup(page, baseURL!);
  const sourceId = await account("Utama", 500000);
  const targetId = await account("Cabang", 0);
  const { id } = await api(endpoint, { sourceId, targetId, amount: 100000, fee: 0, date: day(), requestId: randomUUID() });
  await statement("Utama", [["OUT-1", -100000], ["OUT-2", -100000]]);
  await statement("Cabang", [["IN-1", 100000]]);
  const dialog = await open();
  await expect(dialog.getByRole("button", { name: "Pilih pasangan" })).toHaveCount(2);
  await dialog.getByRole("region", { name: "OUT-2 → IN-1" }).getByRole("button", { name: "Pilih pasangan" }).click();
  await expect(dialog).toContainText("Saldo dan biaya tetap sama");
  const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(endpoint));
  await dialog.getByRole("button", { name: "Konfirmasi transfer" }).click();
  const payload = (await request).postDataJSON();
  expect(payload).toMatchObject({ sourceId, targetId, existingId: id });
  expect(payload).not.toHaveProperty("incomingReference");
  expect(payload).not.toHaveProperty("outgoingReference");
  await expect(dialog.getByRole("region", { name: "Utama" })).toContainText("1 belum dicocokkan");
  await expect(dialog.getByRole("region", { name: "Cabang" })).toContainText("0 belum dicocokkan");
  expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: 500000, difference: 0 });
  expect((await api(endpoint + "?currencyCode=IDR")).history).toMatchObject([{ id, paired: true }]);
  await dialog.getByRole("button", { name: "Transfer antar rekening" }).click();
  await dialog.getByRole("button", { name: "Riwayat" }).click();
  await expect(dialog).toContainText("Mutasi cocok");
});

test("pairing new statement entries previews the fee and posts it only on confirmation", async ({ page, baseURL }) => {
  const { api, account, statement, open } = await setup(page, baseURL!);
  await account("Utama", 500000);
  await account("Cadangan", 0);
  await statement("Utama", [["DEBIT", -102500]]);
  await statement("Cadangan", [["KREDIT", 100000]]);
  const dialog = await open();
  await dialog.getByRole("button", { name: "Pilih pasangan" }).click();
  await expect(dialog).toContainText(/Biaya administrasi.*2\.500/);
  await expect(dialog).toContainText(/397\.500/);
  expect((await api(balances + "?currencyCode=IDR")).cash).toBe(500000);
  await dialog.getByRole("button", { name: "Konfirmasi transfer" }).click();
  await expect(dialog.getByRole("region", { name: "Utama" })).toContainText("0 belum dicocokkan");
  await expect(dialog.getByRole("region", { name: "Cadangan" })).toContainText("0 belum dicocokkan");
  expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: 497500, difference: 0 });
  expect((await api(endpoint + "?currencyCode=IDR")).history).toMatchObject([{ amount: 100000, fee: 2500, paired: true }]);
});
