import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const now = new Date(Date.now() + 7 * 3600000);
const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 5)).toISOString().slice(0, 10);
const month = date.slice(0, 7);
const endpoint = "/api/v1/reports/monthly-close";

async function setup(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Check-Bank-153", businessName: "Kedai Pagi",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  return async (path: string, data?: object) => {
    const result = await page.request.fetch(path, { method: data ? "POST" : "GET", headers, data });
    expect(result.ok(), path + " " + result.status()).toBe(true);
    return (await result.json()).data;
  };
}

test("mobile bank verification compares independent balances and keeps the same signed amount on retry", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "id");
  const bank = await api("/api/v1/reports/opening-balances", {
    requestId: randomUUID(), account: "Bank USD", kind: "bank", date, currencyCode: "USD", amount: 200,
  });
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const checks = dialog.getByRole("region", { name: "Pemeriksaan akhir bulan" });
  const input = checks.getByRole("textbox", { name: /Saldo akhir bank · Bank USD/ });
  const lock = dialog.getByRole("button", { name: "Kunci " + month });
  const consent = dialog.getByRole("checkbox");
  await expect(checks).toContainText("Saldo bank belum diverifikasi");
  await expect(lock).toBeDisabled();
  await consent.check();
  await expect(lock).toBeEnabled();
  await input.fill("2,001");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(lock).toBeDisabled();
  await input.fill("2,00");
  await expect(checks).toContainText("Saldo bank sesuai buku.");
  await expect(lock).toBeEnabled();
  await input.fill("0");
  await expect(lock).toBeDisabled();
  await consent.check();
  await input.fill("-0,01");
  await expect(consent).not.toBeChecked();
  await expect(checks).toContainText(/Selisih bank − buku.*-US\$\s?2,01/);
  await consent.check();
  await expect(lock).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  let attempt: object | undefined;
  await page.route("**" + endpoint, async route => {
    attempt = route.request().postDataJSON();
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await lock.click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
  expect(attempt).toMatchObject({ bankBalances: [{ accountId: bank.id, amount: "-1" }], acknowledgeWarnings: true });
  await page.reload();
  await page.getByRole("button", { name: "Periksa penyimpanan" }).click();
  const calls: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/monthly-close/requests/") || (req.url().endsWith(endpoint) && req.method() === "POST")) {
      calls.push(req.method() + " " + new URL(req.url()).pathname);
    }
  });
  await dialog.getByRole("button", { name: "Periksa penyimpanan" }).click();
  const archive = dialog.getByRole("button", { name: "Lihat arsip" });
  await expect(archive).toBeVisible();
  expect(calls).toEqual(["GET /api/v1/reports/monthly-close/requests/" + (attempt as { requestId: string }).requestId]);
  await archive.click();
  await expect(checks).toContainText(/Saldo buku.*2,00.*Saldo akhir bank.*-US\$\s?0,01/);
  await expect(checks.getByRole("textbox")).toHaveCount(0);
  const state = await api(endpoint + "?month=" + month);
  expect(state.history).toHaveLength(1);
  const path = endpoint + "/" + state.history[0].id;
  const previous = await api(path);
  for (const check of previous.checks) {
    delete check.bankVerification;
    for (const account of check.accounts) delete account.actual;
  }
  await page.route("**" + path, route => route.fulfill({ json: { data: previous } }));
  await dialog.getByRole("button", { name: "Kembali" }).click();
  await archive.click();
  await expect(checks).toContainText("Arsip lama belum mencatat saldo akhir bank.");
  await expect(checks).not.toContainText("Saldo bank belum diverifikasi.");
});

test("an imported bank total never substitutes for an actual ending balance", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "en");
  const bank = await api("/api/v1/reports/opening-balances", {
    requestId: randomUUID(), account: "Bank Toko", kind: "bank", date, currencyCode: "IDR", amount: 100000,
  });
  await api("/api/v1/bank-reconciliation/import", { account: "Bank Toko",
    csv: "date,reference,description,amount,currency\n" + date + ",IN,Deposit,25000,IDR" });
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: "Close books", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const checks = dialog.getByRole("region", { name: "Month-end checks" });
  const input = checks.getByRole("textbox", { name: /Bank ending balance · Bank Toko/ });
  await expect(input).toHaveValue("");
  await expect(checks).toContainText(/Imported balance.*125\.000/);
  await input.fill("118500");
  await expect(checks).toContainText(/Bank minus book.*\+Rp\s?18\.500/);
  await expect(checks).toContainText(/Bank minus imported.*-Rp\s?6\.500/);
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
  await expect(checks.getByRole("link", { name: "Review entries · Bank Toko" })).toHaveAttribute("href",
    "/dashboard/payments/reconciliation?accountId=" + bank.id + "&from=" + month + "-01&to=" + last);
  await input.clear();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Lock " + month }).click();
  await dialog.getByRole("button", { name: "View archive" }).click();
  await expect(checks).toContainText("Bank balance unverified.");
  await expect(checks).toContainText(/Imported balance.*125\.000/);
  await expect(checks.getByRole("link")).toHaveCount(0);
  await expect(checks.getByRole("textbox")).toHaveCount(0);
});
