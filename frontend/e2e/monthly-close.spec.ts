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
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const expense = (amount: number, currencyCode = "IDR", postingDate = date) => ({
    idempotencyKey: randomUUID(), categoryType: "operational", description: "Kurir",
    date: postingDate, amount, currencyCode,
  });
  return { api, headers, expense };
}

test("mobile owner closes all currencies, retries a lost response once and retains an immutable archive after reopening",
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
    await expect(warning).toContainText("1 baris faktur belum memiliki HPP");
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
    let original: object | undefined;
    await page.route("**/api/v1/" + endpoint, async route => {
      original = route.request().postDataJSON();
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await committed.dispose();
      await route.abort("connectionreset");
    }, { times: 1 });
    await lock.click();
    await expect(dialog.getByRole("alert")).toContainText("Hasil penyimpanan belum diketahui");
    await page.reload();
    await page.getByRole("button", { name: "Periksa penyimpanan" }).click();
    const confirmation = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(endpoint));
    await button("Periksa penyimpanan").click();
    expect((await confirmation).postDataJSON()).toEqual(original);
    await expect(dialog).toContainText("Terkunci sampai akhir " + month);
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
