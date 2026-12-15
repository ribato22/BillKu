import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const path = "/dashboard/payments/reconciliation";
const bank = "bank-reconciliation";
const day = "2025-02-28";

async function setup(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Filter-BillKu-test", businessName: "Kedai Mutasi",
  } });
  expect(signup.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  async function api(endpoint: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + endpoint, { headers, method: data ? "POST" : "GET", data });
    expect(response.ok(), endpoint + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  async function upload(account: string, rows: string[]) {
    const { id } = await api("reports/opening-balances", { requestId: randomUUID(), kind: "bank", currencyCode: "IDR",
      account, date: "2025-02-01", amount: 500000 });
    const body = { account, accountId: id, mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain",
      defaultCurrency: "IDR", includeOutgoing: true,
      columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
      csv: ["date,reference,description,amount,currency", ...rows].join("\n") };
    const { reviewVersion } = await api(bank + "/preview", body);
    await api(bank + "/import", { ...body, requestId: randomUUID(), reviewVersion, acceptWarnings: true });
    return id as string;
  }
  return { api, upload, dialog: page.getByRole("dialog") };
}

test("cash book links to its bank, with duplicate warnings and optional unmatched filtering", async ({ page, baseURL }) => {
  const { api, upload, dialog } = await setup(page, baseURL!, "id");
  const id = await upload("Bank A", [day + ",REF-A,Biaya admin,-6500,IDR", day + ",REF-B,Penjualan,6500,IDR"]);
  const { id: expense } = await api("expenses", { idempotencyKey: randomUUID(), cashAccountId: id,
    categoryType: "operational", description: "Biaya admin", amount: 6500, date: day, currencyCode: "IDR" });
  const [entry] = await api(bank + "?direction=outgoing");
  await api(bank + "/" + entry.id + "/record", { kind: "expense", id: expense, expectedVersion: entry.version });
  await upload("Bank B", [day + ",REF-A,Transfer,-6500,IDR", day + ",REF-C,Transfer,25000,IDR"]);
  await page.goto("/dashboard/reports/balance-sheet");
  await page.getByRole("button", { name: /Buku kas/ }).click();
  await dialog.getByRole("region", { name: "Bank A" }).getByRole("link", { name: "Telusuri mutasi" }).click();
  const ledger = page.getByRole("region", { name: "Daftar mutasi", exact: true });
  const fee = ledger.getByRole("region", { name: "REF-A" });
  await expect(fee).toContainText("Potensi duplikat");
  expect(new URL(page.url()).searchParams.get("accountId")).toBe(id);
  await expect(ledger).toContainText("1 mutasi belum dicocokkan dalam hasil filter.");
  await expect(ledger.getByRole("region", { name: "REF-C" })).toHaveCount(0);
  await ledger.getByRole("button", { name: /Filter mutasi/ }).click();
  await expect(dialog.getByLabel("Rekening bank")).toHaveValue(id);
  await expect(dialog.getByLabel("Tanggal mulai")).toHaveValue("2025-02-01");
  await dialog.getByLabel("Tanggal mulai").fill("2025-03-01");
  await dialog.getByLabel("Tanggal akhir").fill(day);
  const apply = dialog.getByRole("button", { name: "Terapkan filter" });
  await expect(apply).toBeDisabled();
  await dialog.getByLabel("Tanggal mulai").fill(day);
  await dialog.getByLabel("Nominal persis").fill("-6500");
  await expect(apply).toBeDisabled();
  await dialog.getByLabel("Nominal persis").fill("6500,00");
  await dialog.getByLabel("Referensi atau keterangan").fill("admin");
  await dialog.getByLabel("Arah mutasi").selectOption("outgoing");
  await dialog.getByLabel("Hanya potensi duplikat").check();
  await expect(apply).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await apply.click();
  await expect(ledger).toContainText("0 mutasi belum dicocokkan dalam hasil filter.");
  await expect(fee).toHaveCount(1);
  expect(new URL(page.url()).searchParams.has("q")).toBe(false);
  expect(new URL(page.url()).searchParams.has("amount")).toBe(false);
  await ledger.getByLabel("Tampilkan yang belum dicocokkan").check();
  await expect(ledger).toContainText("Tidak ada mutasi yang sesuai.");
  await ledger.getByRole("button", { name: "Hapus filter" }).click();
  await expect(fee).toHaveCount(2);
  await expect(ledger.getByRole("region", { name: "REF-C" })).toHaveCount(1);
  expect(new URL(page.url()).searchParams.has("accountId")).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(361);
});

test("month drilldown keeps inclusive WIB filters across pages and returns to page one on reference search", async ({ page, baseURL }) => {
  const { upload, dialog } = await setup(page, baseURL!, "en");
  const id = await upload("Branch", ["2025-03-01,OTHER,Transfer,8000,IDR", "2025-02-01,START,Transfer,7000,IDR",
    ...Array.from({ length: 20 }, (_, i) => day + ",END-" + i + ",Transfer,9000,IDR")]);
  await page.goto(path + "?accountId=" + id + "&from=2025-02-01&to=" + day);
  const ledger = page.getByRole("region", { name: "Bank transactions", exact: true });
  await expect(ledger).toContainText("21 unmatched in these results.");
  await expect(ledger.getByRole("region", { name: "OTHER" })).toHaveCount(0);
  await ledger.getByRole("button", { name: "Next" }).click();
  await expect(ledger.getByRole("region", { name: "START" })).toBeVisible();
  await ledger.getByRole("button", { name: /Filter entries/ }).click();
  await dialog.getByLabel("Reference or description").fill("END-14");
  await dialog.getByRole("button", { name: "Apply filters" }).click();
  await expect(ledger.getByRole("region", { name: "END-14" })).toBeVisible();
  await expect(ledger).toContainText("1 unmatched in these results.");
  await expect(ledger.getByRole("button", { name: "Next" })).toHaveCount(0);
});
