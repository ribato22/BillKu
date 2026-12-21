import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

const endpoint = "reports/monthly-close";
const nowWib = new Date(Date.now() + 7 * 3_600_000);
const monthAt = (offset: number) =>
  new Date(Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
const month = monthAt(-1);
const date = month + "-09";

async function shop(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Closing-BillKu-test", businessName: "Kedai Tutup Buku",
  } });
  expect(registered.ok()).toBe(true);
  const { accessToken, business, user } = (await registered.json()).data;
  const headers = { Authorization: "Bearer " + accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const expense = (amount: number, currencyCode = "IDR", postingDate = date) => ({
    idempotencyKey: randomUUID(), categoryType: "operational", description: "Kurir",
    date: postingDate, amount, currencyCode,
  });
  return { api, headers, expense, stockKey: "stock:" + business.id + ":" + user.id };
}

function watchClosure(page: Page) {
  const checks: string[] = [];
  const writes: { action: string; requestId: string; acknowledgeWarnings: boolean }[] = [];
  const path = "/api/v1/" + endpoint;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === path && request.method() === "POST") writes.push(request.postDataJSON());
    if (url.pathname.startsWith(path + "/requests/")) checks.push(request.method() + " " + url.pathname.slice(path.length));
  });
  return { checks, writes };
}

async function loseReply(page: Page) {
  await page.route("**/api/v1/" + endpoint, async route => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
}

test("shift checks keep offsetting cash differences visible and send the owner to the register history",
  async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const { api } = await shop(page);
    const open = () => api("pos/sessions/open", { cashierName: "Kasir Melati", openingCash: 100000 });
    for (const amount of [98000, 102000]) {
      const shift = await open();
      await api("pos/sessions/" + shift.id + "/close", {
        closingCash: amount, expectedVersion: shift.shiftVersion, expectedTotalTx: 0,
        closingReason: amount < 100000 ? "Koin tertinggal" : "Koin ditemukan",
      });
    }
    await open();
    await page.goto("/dashboard/reports/profit-loss");
    await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const panel = dialog.getByRole("region", { name: "Sif kasir" });
    await expect(panel).toHaveCount(0);
    await dialog.getByLabel("Bulan laporan (WIB)").fill(monthAt(0));
    await expect(panel).toContainText("1 sif masih terbuka");
    await expect(panel).toContainText("2 sif dengan selisih belum diselesaikan");
    await expect(panel).toContainText("Kasir Melati");
    await expect(panel).toContainText(/Selisih akhir bersih\s*Rp\s?0/);
    await expect(panel).toContainText(/Total selisih akhir absolut\s*Rp\s?4\.000/);
    await panel.getByText(/Rincian sif/).click();
    await expect(panel.getByText("Koin tertinggal", { exact: true })).toBeVisible();
    await expect(panel.getByText("Koin ditemukan", { exact: true })).toBeVisible();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.getByRole("link", { name: "Buka riwayat sif" }).click();
    await expect(page.getByRole("dialog", { name: "Riwayat sif" })).toBeVisible();
  });

test("mobile owner closes all currencies, checks a lost response without writing and retains an immutable archive after reopening",
  async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const { api, headers, expense } = await shop(page);
    const customer = await api("customers", { name: "Pelanggan Uji" });
    const invoice = { customerId: customer.id, issueDate: date, dueDate: date, taxEnabled: false,
      items: [{ description: "Kopi", qty: 1, unitPrice: 1250 }] };
    await api("invoices", { ...invoice, currencyCode: "IDR" });
    const billed = await api("invoices", { ...invoice, currencyCode: "USD" });
    await api("invoices/" + billed.id + "/status", { status: "sent" }, "PATCH");
    await api("invoices/" + billed.id + "/payments", { date, amount: 1250, method: "cash" });
    await api("expenses", expense(15000));
    await api("expenses", expense(425, "USD"));
    await api("bank-reconciliation/import", {
      account: "Rekening uji", csv: "date,reference,description,amount,currency\n" + date + ",RB-IN,Mutasi,15000,IDR",
    });
    await page.goto("/dashboard/reports/profit-loss");
    await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const selector = dialog.getByLabel("Bulan laporan (WIB)");
    await expect(selector).toHaveValue(month);
    await selector.fill(monthAt(0));
    await expect(dialog).toContainText("Bulan berjalan belum bisa ditutup");
    await expect(button("Kunci " + monthAt(0))).toHaveCount(0);
    await selector.fill(month);
    await expect(dialog).toContainText("Bulan sebelumnya ikut terkunci");
    const warning = dialog.getByRole("region", { name: "Periksa sebelum mengunci" });
    await expect(warning).toContainText("1 baris penjualan belum memiliki HPP");
    await expect(warning).toContainText("1 faktur masih berupa draf");
    await expect(warning).toContainText("1 mutasi bank belum dicocokkan");
    await expect(dialog.getByRole("region", { name: "IDR" })).toContainText(/Rp\s?15\.000/);
    const usd = dialog.getByRole("region", { name: "USD" });
    await expect(usd).toContainText("Laba bersih sementara");
    await expect(usd).toContainText(/US\$\s?8,25/);
    const lock = button("Kunci " + month);
    await expect(lock).toBeDisabled();
    await warning.getByRole("checkbox").check();
    await expect(lock).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await context.setOffline(true);
    await expect(lock).toBeDisabled();
    await context.setOffline(false);
    await expect(lock).toBeEnabled();
    const { checks, writes } = watchClosure(page);
    await loseReply(page);
    await lock.click();
    await expect(dialog.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
    await page.reload();
    await page.getByRole("button", { name: "Periksa penyimpanan" }).click();
    expect(checks).toEqual([]);
    await button("Periksa penyimpanan").click();
    await expect(dialog).toContainText("Terkunci sampai akhir " + month);
    expect(writes).toHaveLength(1);
    expect(checks).toEqual(["GET /requests/" + writes[0].requestId]);
    const preview = await api(endpoint + "?month=" + month);
    expect(preview.history).toHaveLength(1);
    const earlier = expense(11000, "IDR", monthAt(-2) + "-01");
    for (const data of [earlier, expense(500)]) {
      const blocked = await page.request.post("/api/v1/expenses", { headers, data });
      expect(blocked.status()).toBe(409);
    }
    await button("Lihat arsip").click();
    await expect(usd).toContainText(/US\$\s?8,25/);
    const file = page.waitForEvent("download");
    await button("Unduh JSON").click();
    const archive = JSON.parse(await readFile(await (await file).path(), "utf8"));
    expect(archive).toMatchObject({ month, timeZone: "Asia/Jakarta", id: preview.history[0].id });
    expect(archive.reports).toHaveLength(2);

    await page.goto("/dashboard/reports/balance-sheet");
    await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
    const reason = dialog.getByLabel("Alasan membuka ulang");
    const reopen = button("Buka ulang " + month);
    await reason.fill("   ");
    await expect(reopen).toBeDisabled();
    await reason.fill("Tagihan kurir terlambat diterima");
    await reopen.click();
    await expect(dialog).toContainText("Belum ada bulan terkunci");
    await expect(dialog.getByRole("region", { name: "Riwayat tutup buku" })).toContainText("Tagihan kurir terlambat diterima");
    await api("expenses", earlier);
    await api("expenses", expense(20000));
    expect(await api(endpoint + "/" + archive.id)).toEqual(archive);
    await button("Lihat arsip").click();
    await expect(dialog.getByRole("region", { name: "IDR" })).toContainText(/Rp\s?15\.000/);
    await expect(dialog).not.toContainText(/Rp\s?35\.000/);
  });

test("a lost reopen reply survives tab closure and opens the original month from review without a second write",
  async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const { api } = await shop(page);
    const earlier = monthAt(-2);
    const preview = await api(endpoint + "?month=" + earlier);
    await api(endpoint, { action: "close", month: earlier, requestId: randomUUID(), expectedVersion: preview.version });
    await page.goto("/dashboard/reports/profit-loss");
    await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
    const original = page.getByRole("dialog");
    await original.getByLabel("Bulan laporan (WIB)").fill(earlier);
    const reason = "Periksa ongkir yang terlambat";
    await original.getByLabel("Alasan membuka ulang").fill(reason);
    const attempt = watchClosure(page);
    await loseReply(page);
    await original.getByRole("button", { name: "Buka ulang " + earlier }).click();
    await expect(original.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
    expect(attempt.writes).toHaveLength(1);
    await page.close();
    const next = await context.newPage();
    const { checks, writes } = watchClosure(next);
    await next.goto("/dashboard");
    const center = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
    const link = center.getByRole("link", { name: /Buka ulang buku/ });
    await expect(link).not.toContainText(reason);
    await link.click();
    const dialog = next.getByRole("dialog");
    await expect(dialog).toContainText(reason);
    expect(checks).toEqual([]);
    await dialog.getByRole("button", { name: "Periksa penyimpanan", exact: true }).click();
    await expect(dialog).toContainText("Belum ada bulan terkunci");
    await expect(dialog.getByLabel("Bulan laporan (WIB)")).toHaveValue(earlier);
    await expect(dialog.getByRole("region", { name: "Riwayat tutup buku" })).toContainText(reason);
    expect(writes).toEqual([]);
    expect(checks).toEqual(["GET /requests/" + attempt.writes[0].requestId]);
    await next.goto("/dashboard");
    await expect(next.getByRole("heading", { name: "Ringkasan usaha" })).toBeVisible();
    await expect(center).toHaveCount(0);
  });

test("missing close survives failed lookup and needs a fresh review of local stock and changed totals before locking",
  async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const { api, expense, stockKey } = await shop(page);
    await page.goto("/dashboard/reports/profit-loss");
    await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const lock = button("Kunci " + month);
    const { checks, writes } = watchClosure(page);
    await page.route("**/api/v1/" + endpoint, route => route.abort("connectionreset"), { times: 1 });
    await lock.click();
    await expect(dialog.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
    const check = button("Periksa penyimpanan");
    const review = button("Tinjau ulang");
    const lookup = "GET /requests/" + writes[0].requestId;
    await page.route("**/api/v1/" + endpoint + "/requests/*", route => route.abort(), { times: 1 });
    await check.click();
    await expect(check).toBeEnabled();
    await expect(review).toHaveCount(0);
    expect(checks).toEqual([lookup]);
    await page.reload();
    await page.getByRole("button", { name: "Periksa penyimpanan", exact: true }).click();
    await check.click();
    await expect(review).toBeEnabled();
    expect(checks).toEqual([lookup, lookup]);
    expect(writes).toHaveLength(1);
    await api("expenses", expense(13500));
    await page.evaluate(({ key, change }) => localStorage.setItem(key, JSON.stringify(change)), {
      key: stockKey, change: {
        target: { id: randomUUID(), name: "Teh", currentStock: 12, unit: "pak" },
        body: { requestId: randomUUID(), expectedStock: 12, adjustment: 3 },
      },
    });
    await review.click();
    await expect(dialog).toContainText(/Rp\s?13\.500/);
    await expect(dialog).toContainText("1 transaksi di peramban ini");
    await expect(lock).toBeDisabled();
    expect(checks).toEqual([lookup, lookup, lookup]);
    expect(writes).toHaveLength(1);
    expect((await api(endpoint + "?month=" + month)).history).toHaveLength(0);
    await dialog.getByRole("checkbox").check();
    await lock.click();
    await expect(dialog).toContainText("Terkunci sampai akhir " + month);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ action: "close", acknowledgeWarnings: true });
    expect(writes[1].requestId).not.toEqual(writes[0].requestId);
    expect((await api(endpoint + "?month=" + month)).history).toHaveLength(1);
  });

test("monthly close rejects stale previews, skips no month and only allows the last month to reopen",
  async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
    const { api, expense } = await shop(page);
    await page.goto("/dashboard/reports/profit-loss");
    await page.getByRole("button", { name: "Close books", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const selector = dialog.getByLabel("Report month (WIB)");
    const first = monthAt(-3);
    await selector.fill(first);
    const lock = button("Lock " + first);
    await expect(lock).toBeEnabled();
    await api("expenses", expense(9200, "IDR", first + "-12"));
    await lock.click();
    await expect(dialog.getByRole("alert")).toContainText("Reload and review");
    await button("Reload report").click();
    await expect(dialog).toContainText(/Rp\s?9\.200/);
    await lock.click();
    await expect(dialog).toContainText("Locked through the end of " + first);
    await selector.fill(month);
    await expect(dialog).toContainText("Close subsequent months in order");
    await expect(button("Lock " + month)).toHaveCount(0);
    await button("Review next month (" + monthAt(-2) + ")").click();
    await button("Lock " + monthAt(-2)).click();
    await expect(dialog).toContainText("Locked through the end of " + monthAt(-2));
    await selector.fill(first);
    await expect(dialog).toContainText("Summary for " + first);
    await expect(button("Reopen " + first)).toHaveCount(0);
    await button("View last close (" + monthAt(-2) + ")").click();
    await expect(button("Reopen " + monthAt(-2))).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "View archive" })).toHaveCount(2);
  });
