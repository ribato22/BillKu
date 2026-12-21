import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, timezoneId: "America/Los_Angeles" });
const sheet = "/dashboard/reports/balance-sheet";
const now = new Date(Date.now() + 7 * 3600000);
const day = (month: number, date: number) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + month, date)).toISOString().slice(0, 10);

async function shop(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Neraca-History-01", businessName: "Kedai Bulanan",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  return async (path: string, data?: object, method = data ? "POST" : "GET") => {
    const result = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(result.ok(), path + " " + result.status()).toBe(true);
    return (await result.json()).data;
  };
}

test("mobile historical balance shows earlier debt after a later payment and archives the WIB month-end", async ({ page, baseURL }) => {
  const api = await shop(page, baseURL!, "id");
  const end = day(-1, 0), month = end.slice(0, 7);
  await api("reports/opening-balances", { requestId: randomUUID(), kind: "bank", account: "Rekening toko",
    currencyCode: "IDR", date: day(-2, 1), amount: 5000000 });
  const customer = await api("customers", { name: "Toko A" });
  const invoice = await api("invoices", { customerId: customer.id, issueDate: end, dueDate: end, taxEnabled: false,
    items: [{ description: "Pesanan kopi", qty: 1, unitPrice: 1000000 }] });
  await api("invoices/" + invoice.id + "/status", { status: "sent" }, "PATCH");
  await api("invoices/" + invoice.id + "/payments", { date: day(-1, 2), amount: 1000000, method: "cash" });
  await page.goto(sheet);
  const card = (name: string) => page.locator('[data-slot="card"]').filter({ hasText: name }).first();
  const when = page.getByLabel("Per tanggal (WIB)");
  await expect(card("Kas & Bank")).toContainText(/6\.000\.000/);
  await when.fill(day(-1, 3));
  await page.getByRole("checkbox", { name: /Bandingkan dengan akhir bulan/ }).check();
  const comparison = page.getByRole("region", { name: "Perbandingan Neraca" });
  await expect(comparison.getByText("Kas & Bank", { exact: true }).locator("..")).toContainText(/5\.000\.000.*6\.000\.000.*Selisih \+Rp\s?1\.000\.000/);
  await expect(comparison.getByText("Piutang Usaha").locator("..")).toContainText(/1\.000\.000.*Selisih -Rp\s?1\.000\.000/);
  await page.getByRole("combobox").selectOption("USD");
  await expect(comparison).toContainText("USD");
  // The heading renders before the previous month's balance arrives. Wait for
  // its rows so a currency switch cannot cancel the comparison under test.
  await expect(comparison.getByText("Kas & Bank", { exact: true })).toBeVisible();
  await expect(comparison).not.toContainText("6.000.000");
  await expect(when).toHaveValue(day(-1, 3));
  await page.getByRole("combobox").selectOption("IDR");
  await expect(comparison).toContainText("IDR");
  await expect(comparison.getByText("Piutang Usaha").locator("..")).toContainText("1.000.000");
  await when.fill(end);
  await expect(card("Piutang Usaha")).toContainText(/1\.000\.000/);
  await expect(card("Kas & Bank")).toContainText(/5\.000\.000/);
  await expect(comparison.getByText("Kas & Bank", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Pilih bulan arus kas (WIB)")).toHaveValue(month);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Bulan laporan (WIB)")).toHaveValue(month);
  const idr = dialog.getByRole("region", { name: "IDR", exact: true });
  await expect(idr.getByText("Piutang Usaha").locator("..")).toContainText("1.000.000");
  // This fixture has an unverified bank balance. Acknowledge it and wait for
  // the local pending-cost check before requesting the archive.
  await dialog.getByRole("checkbox").check();
  const lock = dialog.getByRole("button", { name: "Kunci " + month });
  await expect(lock).toBeEnabled();
  await lock.click();
  const archive = dialog.getByRole("button", { name: "Lihat arsip" });
  await expect(archive).toBeVisible();
  await archive.click();
  await expect(dialog.getByRole("heading", { name: "Arsip tutup buku" })).toBeVisible();
  await expect(idr.getByText("Kas & Bank", { exact: true }).locator("..")).toContainText("5.000.000");
  await expect(idr.getByText("Piutang Usaha").locator("..")).toContainText("1.000.000");
  for (const label of ["Utang pemasok", "Saldo pelanggan", "Persediaan"]) await expect(idr.getByText(label, { exact: true })).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const { history } = await api("reports/monthly-close?month=" + month);
  const path = "reports/monthly-close/" + history[0].id;
  const snapshot = await api(path);
  expect(snapshot.reports[0].balanceSheet).toMatchObject({
    asOf: end + "T16:59:59.999Z", openingCash: 5000000, assets: { cash: 5000000, receivables: 1000000 },
  });
  // A pre-upgrade archive must never be filled with current figures.
  delete snapshot.reports[0].balanceSheet;
  await page.route("**/api/v1/" + path, route => route.fulfill({ json: { data: snapshot } }));
  await dialog.getByRole("button", { name: "Kembali" }).click();
  await expect(archive).toBeVisible();
  await archive.click();
  await expect(idr).toContainText("Neraca belum disimpan");
  await expect(idr.getByText("Piutang Usaha")).toHaveCount(0);
});

test("mobile prior month rejects a wrong cutoff, scales minor units and marks incomplete stock", async ({ page, baseURL }) => {
  const api = await shop(page, baseURL!, "en");
  const original = await api("reports/balance-sheet?currencyCode=USD");
  let unavailable = true;
  await page.route("**/api/v1/reports/balance-sheet?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const prior = params.get("asOf") === "2024-02-29";
    if (params.get("currencyCode") !== "USD" || (!prior && params.get("asOf") !== "2024-03-31")) return route.continue();
    const date = prior && !unavailable ? "2024-02-29" : "2024-03-31";
    return route.fulfill({ json: { data: { ...original, asOf: date + "T16:59:59.999Z",
      currencyMinorUnit: prior ? 0 : 2, assets: { ...original.assets, cash: prior ? 12 : 1205, supplierAdvances: prior ? 3 : 0 },
      inventoryValuation: { ...original.inventoryValuation, applicable: true, historyIncomplete: prior },
    } } });
  });
  await page.goto(sheet);
  await page.getByRole("combobox").selectOption("USD");
  await page.getByLabel("As of (WIB)").fill("2024-03-31");
  await page.getByRole("checkbox", { name: "Compare with previous month-end" }).check();
  const comparison = page.getByRole("region", { name: "Balance sheet comparison" });
  await expect(comparison.getByRole("alert")).toBeVisible();
  unavailable = false;
  await comparison.getByRole("button", { name: "Try Again" }).click();
  await expect(comparison.getByText("Cash & Bank", { exact: true }).locator("..")).toContainText(/12,00.*12,05.*Change \+US\$\s?0,05/);
  await expect(comparison).toContainText("Feb 29, 2024");
  await expect(comparison).toContainText("Stock history is incomplete");
  await expect(comparison.getByText("Supplier advances").locator("..")).toContainText("3,00");
  await expect(comparison.getByText(/provisional equity/i).locator("..")).not.toContainText("Change");
  await page.getByLabel("As of (WIB)").fill("2099-01-01");
  await expect(page.getByRole("alert").filter({ hasText: "Select today" })).toBeVisible();
  await expect(comparison).toHaveCount(0);
  await page.getByRole("button", { name: "Today" }).click();
  await expect(page.getByLabel("As of (WIB)")).toHaveValue(now.toISOString().slice(0, 10));
});
