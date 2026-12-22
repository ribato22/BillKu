import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 } });
const url = "/api/v1/bank-reconciliation";
const ref = "BANK-SAME-REFERENCE";
const csv = "date,reference,description,amount,currency\n2026-02-15," + ref + ",PRIVATE-STATEMENT,145000,IDR";

async function setup(page: Page, baseURL: string, locale = "id") {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Billku-bank-account-test", businessName: "Usaha Rekening",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function account(account: string, kind = "bank") {
    const opening = await page.request.post("/api/v1/reports/opening-balances", { headers, data: {
      requestId: randomUUID(), account, date: "2026-01-01", kind, currencyCode: "IDR", amount: 0,
    } });
    expect(opening.ok()).toBe(true);
    return (await opening.json()).data.id as string;
  }
  const first = await account("Bank Utama");
  const second = await account("Bank Cabang");
  await account("Laci", "cash");
  await page.goto("/dashboard/payments/reconciliation");
  const picker = page.getByRole("combobox", { name: /nama rekening|account name/i });
  const file = page.getByLabel(/berkas csv|csv file/i);
  const preview = page.getByRole("button", { name: /pratinjau mutasi|preview transactions/i });
  const submit = page.getByRole("button", { name: /^(impor mutasi|import transactions)$/i });
  const chooseFile = () => file.setInputFiles({ name: "mutasi.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const rows = async () => (await (await page.request.get(url, { headers })).json()).data;
  return { first, second, picker, file, chooseFile, preview, submit, rows };
}

test("a phone owner checks an import from Ringkasan after a lost reply without sending the CSV again", async ({ page, baseURL }) => {
  const { first, second, picker, file, chooseFile, preview, submit, rows } = await setup(page, baseURL!);
  await expect(picker.locator("option")).toHaveCount(3);
  await expect(picker).not.toContainText("Laci");
  await expect(picker).toHaveValue("");
  await picker.selectOption(first);
  await chooseFile();
  await preview.click();
  await submit.click();
  await expect(page.getByRole("region", { name: ref, exact: true })).toBeVisible();
  await picker.selectOption(second);
  await chooseFile();
  await preview.click();
  const accept = page.getByRole("checkbox", { name: /Saya sudah memeriksa/ });
  const review = page.getByRole("region", { name: "Pratinjau mutasi" });
  await expect(review).toContainText("Potensi duplikat");
  await expect(review).toContainText("Bank Utama");
  await expect(review).toContainText("Bank Cabang");
  await expect(submit).toBeDisabled();
  await accept.check();
  await picker.selectOption(first);
  await expect(review).toHaveCount(0);
  await picker.selectOption(second);
  await preview.click();
  await expect(accept).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await accept.check();
  expect(await rows()).toHaveLength(1);
  let request: unknown;
  await page.route("**" + url + "/import", async route => {
    request = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await submit.click();
  const retry = page.getByRole("button", { name: "Periksa hasil impor" });
  await expect(retry).toBeVisible();
  expect(request).toMatchObject({ accountId: second, account: "Bank Cabang", acceptWarnings: true,
    requestId: expect.any(String), reviewVersion: expect.any(String), csv });
  await expect(picker).toBeDisabled();
  await expect(file).toBeDisabled();
  await expect(accept).toBeDisabled();
  const checks: object[] = [];
  const writes: string[] = [];
  page.on("request", req => {
    if (req.url().endsWith(url + "/import/status")) checks.push(req.postDataJSON());
    if (req.url().endsWith(url + "/import")) writes.push(req.url());
  });
  const { requestId, reviewVersion } = request as { requestId: string; reviewVersion: string };
  await page.goto("/dashboard");
  const center = page.getByRole("region", { name: "Perlu diperiksa" });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  await center.getByRole("link", { name: /Impor mutasi bank/ }).click();
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(checks).toEqual([{ requestId, reviewVersion }, { requestId, reviewVersion }]);
  expect(writes).toEqual([]);
  await expect(page.getByRole("region", { name: ref, exact: true })).toHaveCount(2);
  expect(await rows()).toHaveLength(2);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("PRIVATE-STATEMENT");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(361);
});

test("an import is only resent after a missing status, explicit consent and a fresh read", async ({ page, baseURL }) => {
  const { first, picker, chooseFile, preview, submit, rows } = await setup(page, baseURL!);
  await picker.selectOption(first);
  await chooseFile();
  await preview.click();
  const writes: object[] = [];
  const checks: object[] = [];
  page.on("request", req => {
    if (req.url().endsWith(url + "/import/status")) checks.push(req.postDataJSON());
    if (req.url().endsWith(url + "/import")) writes.push(req.postDataJSON());
  });
  await page.route("**" + url + "/import", route => route.abort(), { times: 1 });
  await submit.click();
  const check = page.getByRole("button", { name: "Periksa hasil impor" });
  const retry = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await page.route("**" + url + "/import/status", route => route.fulfill({ json: { data: { status: "saved" } } }), { times: 1 });
  await check.click();
  await expect(page.getByText(/Status impor belum dapat diperiksa/)).toBeVisible();
  await expect(retry).toHaveCount(0);
  await check.click();
  await expect(retry).toBeEnabled();
  expect(writes).toHaveLength(1);
  expect(await rows()).toHaveLength(0);
  await retry.click();
  await expect(check).toHaveCount(0);
  expect(writes).toEqual([writes[0], writes[0]]);
  const { requestId, reviewVersion } = writes[0] as { requestId: string; reviewVersion: string };
  expect(checks).toEqual(Array(3).fill({ requestId, reviewVersion }));
  expect(await rows()).toHaveLength(1);
});

test("a missing import after tab closure needs a new file review and never persists statement rows", async ({ page, baseURL, context }) => {
  const { first, picker, chooseFile, preview, submit } = await setup(page, baseURL!);
  await picker.selectOption(first);
  await chooseFile();
  await preview.click();
  await page.route("**" + url + "/import", route => route.abort(), { times: 1 });
  await submit.click();
  await expect(page.getByRole("button", { name: "Periksa hasil impor" })).toBeVisible();
  const local = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(local).not.toContain("PRIVATE-STATEMENT");
  expect(local).not.toContain(ref);
  await page.close();
  const next = await context.newPage();
  const writes: object[] = [];
  next.on("request", req => { if (req.url().endsWith(url + "/import")) writes.push(req.postDataJSON()); });
  await next.goto("/dashboard/payments/reconciliation");
  const check = next.getByRole("button", { name: "Periksa hasil impor" });
  await check.click();
  await expect(next.getByRole("button", { name: "Kirim ulang" })).toHaveCount(0);
  await next.getByRole("button", { name: "Tutup pemeriksaan" }).click();
  await expect(check).toHaveCount(0);
  await expect(next.getByLabel(/berkas csv/i)).toBeEnabled();
  expect(writes).toHaveLength(0);
});

test("an unavailable recovery store blocks the import before the file is posted", async ({ page, baseURL }) => {
  const { first, picker, chooseFile, preview, submit, rows } = await setup(page, baseURL!);
  await picker.selectOption(first);
  await chooseFile();
  await preview.click();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("bank-import-csv:")) throw new DOMException("Storage full", "QuotaExceededError");
      set.call(this, key, value);
    };
  });
  const writes: string[] = [];
  page.on("request", req => { if (req.url().endsWith(url + "/import")) writes.push(req.url()); });
  await submit.click();
  await expect(page.getByRole("alert").filter({ hasText: "penyimpanan peramban" })).toBeVisible();
  await expect(submit).toBeEnabled();
  expect(writes).toHaveLength(0);
  expect(await rows()).toHaveLength(0);
});

test("a rejected import requires another review and a new request", async ({ page, baseURL }) => {
  const { first, picker, chooseFile, preview, submit, rows } = await setup(page, baseURL!, "en");
  await picker.selectOption(first);
  await chooseFile();
  await preview.click();
  let requestId: string | undefined;
  await page.route("**" + url + "/import", async route => {
    requestId = route.request().postDataJSON().requestId;
    await route.fulfill({ status: 409, json: { message: "The statement changed." } });
  }, { times: 1 });
  await submit.click();
  await expect(page.getByRole("alert").filter({ hasText: "The statement changed." })).toBeVisible();
  await expect(submit).toHaveCount(0);
  expect(await rows()).toHaveLength(0);
  await preview.click();
  const retry = page.waitForRequest("**" + url + "/import");
  await submit.click();
  expect(requestId).toBeTruthy();
  expect((await retry).postDataJSON().requestId).not.toBe(requestId);
  await expect(page.getByRole("region", { name: ref, exact: true })).toBeVisible();
  expect(await rows()).toHaveLength(1);
});
