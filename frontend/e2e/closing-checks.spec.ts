import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const now = new Date(Date.now() + 7 * 3600000);
const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 7)).toISOString().slice(0, 10);
const month = date.slice(0, 7);
const endpoint = "/api/v1/reports/monthly-close";

async function setup(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Tutup-BillKu-test", businessName: "Toko Harian",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  return async (path: string, data?: object) => {
    const res = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  };
}

test("a physical cash count requires fresh consent and survives a lost close response and an archived review", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "id");
  const account = await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Laci USD", kind: "cash", date, currencyCode: "USD", amount: 12345,
  });
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const checks = dialog.getByRole("region", { name: "Pemeriksaan akhir bulan" });
  const input = checks.getByRole("textbox", { name: /Kas fisik · Laci USD/ });
  const lock = dialog.getByRole("button", { name: "Kunci " + month });
  const consent = dialog.getByRole("checkbox");
  await expect(input).toHaveValue("");
  const totals = checks.locator("details").filter({ hasText: /Arus kas sesuai Neraca.*123,45/ });
  await expect(totals).toHaveCount(1);
  await totals.locator("summary").click();
  await expect(totals).toContainText(/Saldo awal baru.*123,45/);
  await totals.locator("summary").click();
  await expect(lock).toBeEnabled();
  await input.fill("123,456");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(lock).toBeDisabled();
  await input.fill("123,45");
  await expect(lock).toBeEnabled();
  await input.fill("123,44");
  await expect(lock).toBeDisabled();
  await consent.check();
  await expect(lock).toBeEnabled();
  await input.fill("123,43");
  await expect(consent).not.toBeChecked();
  await expect(lock).toBeDisabled();
  await expect(checks).toContainText(/Selisih kas fisik.*0,02/);
  await consent.check();
  await expect(lock).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  let first: object | undefined;
  await page.route("**" + endpoint, async route => {
    first = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await lock.click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
  expect(first).toMatchObject({ acknowledgeWarnings: true, cashCounts: [{ accountId: account.id, amount: "12343" }] });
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
  expect(calls).toEqual(["GET /api/v1/reports/monthly-close/requests/" + (first as { requestId: string }).requestId]);
  await archive.click();
  await expect(checks).toContainText("Pemilik menyetujui penutupan dengan catatan");
  await expect(totals).toHaveCount(1);
  await expect(checks).toContainText(/Saldo buku.*123,45.*Kas fisik.*123,43/);
  await expect(checks.getByRole("textbox")).toHaveCount(0);
  const state = await api("reports/monthly-close?month=" + month);
  expect(state.history).toHaveLength(1);
  const path = "reports/monthly-close/" + state.history[0].id;
  const previous = await api(path);
  for (const check of previous.checks) delete check.cashReconciliation;
  await page.route("**/api/v1/" + path, route => route.fulfill({ json: { data: previous } }));
  await dialog.getByRole("button", { name: "Kembali" }).click();
  await archive.click();
  await expect(checks).toContainText(/Kas fisik.*123,43/);
  await expect(checks).not.toContainText("Arus kas sesuai Neraca");
  delete previous.checks;
  delete previous.acknowledged;
  await dialog.getByRole("button", { name: "Kembali" }).click();
  await archive.click();
  await expect(dialog).toContainText("Arsip lama ini belum memuat pemeriksaan rekening dan stok");
  await expect(dialog).not.toContainText("123,43");
});

test("one inconsistent currency blocks the close and explains the difference without rounding", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "en");
  await api("reports/opening-balances", {
    requestId: randomUUID(), account: "USD Bank", kind: "bank", date, currencyCode: "USD", amount: 200,
  });
  await page.route("**" + endpoint + "?*", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const check = body.data.checks.find((row: { currencyCode: string }) => row.currencyCode === "USD");
    check.cashReconciliation = {
      opening: "9007199254740993", openingAdjustments: 200, netFlow: -100,
      expected: "9007199254741093", actual: "9007199254741092", difference: "-1",
    };
    body.data.canClose = true;
    body.data.reviewRequired = true;
    await route.fulfill({ response, json: body });
  });
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: "Close books", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const checks = dialog.getByRole("region", { name: "Month-end checks" });
  await expect(checks).toContainText("Cash flow matches the balance sheet");
  await expect(checks.getByRole("alert")).toContainText("Resolve the USD difference before closing");
  const mismatch = checks.locator("details").filter({ hasText: "Cash difference" });
  await expect(mismatch).toContainText(/Cash difference.*-US\$\s?0,01/);
  await expect(mismatch.getByText(/90\.071\.992\.547\.410,93/)).toBeVisible();
  await expect(mismatch.getByText(/90\.071\.992\.547\.410,92/)).toBeVisible();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Lock " + month, exact: true })).toBeDisabled();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("mobile review links unmatched bank entries and incomplete stock to their repair screens", async ({ page, baseURL }) => {
  const api = await setup(page, baseURL!, "en");
  await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Bank Utama", kind: "bank", date, currencyCode: "IDR", amount: 100000,
  });
  await api("bank-reconciliation/import", { account: "Bank Utama",
    csv: "date,reference,description,amount,currency\n" + date + ",IN,Toko,25000,IDR" });
  // Products created today cannot have prior-month stock history in this fresh account.
  await page.route("**" + endpoint + "?*", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const check = body.data.checks.find((row: { currencyCode: string }) => row.currencyCode === "IDR");
    check.stock = [{ id: "one", name: "Kopi", reason: "cost" }, { id: "two", name: "Teh", reason: "history" }];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: "Close books", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const checks = dialog.getByRole("region", { name: "Month-end checks" });
  await expect(checks).toContainText(/Bank Utama.*100\.000.*125\.000.*\+Rp\s?25\.000/);
  await expect(checks).toContainText("Kopi · Missing unit cost");
  await expect(checks).toContainText("Teh · Incomplete stock history");
  await expect(checks.getByRole("link", { name: "Review product costs" })).toHaveAttribute("href", "/dashboard/products?filter=missing-cost");
  await expect(checks.getByRole("link", { name: "Review stock cards" })).toHaveAttribute("href", "/dashboard/stock");
  await expect(checks.getByRole("link", { name: "Reconcile bank entries" })).toHaveAttribute("href", "/dashboard/payments/reconciliation");
  await expect(checks.getByRole("link", { name: "Review accounts on the balance sheet" })).toHaveAttribute("href", "/dashboard/reports/balance-sheet");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
