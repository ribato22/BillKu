import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

const screen = "/dashboard/payments/reconciliation";
const ledger = "bank-reconciliation";
const imports = ledger + "/imports";
const date = "2025-02-01";
const csv = "date,reference,description,amount,currency\n" + date + ",IN-01,Transfer,85000,IDR\n2025-02-02,IN-02,Tunai,15000,IDR";

async function setup(page: Page, baseURL: string, locale = "id") {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Import-history-test", businessName: "Kedai Mutasi",
  } });
  expect(signup.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(response.ok(), path + " " + response.status()).toBeTruthy();
    return (await response.json()).data;
  }
  const account = async (name: string, currencyCode = "IDR", from = date, kind = "bank") => (await api("reports/opening-balances", {
    requestId: randomUUID(), kind, currencyCode, account: name, amount: 500000, date: from,
  })).id as string;
  const sourceId = await account("Bank A");
  const targetId = await account("Bank B");
  const history = () => api(imports + "?page=1&pageSize=10");
  const book = () => api("reports/opening-balances?currencyCode=IDR");
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  return { api, sourceId, targetId, account, history, book, dialog, button };
}

test("mobile import move survives a lost response, changes only statement balances and can be cancelled with history", async ({ page, baseURL }) => {
  const { api, sourceId, targetId, account, history, book, dialog, button } = await setup(page, baseURL!);
  await account("USD", "USD");
  await account("Belum aktif", "IDR", "2025-02-02");
  await account("Tunai", "IDR", date, "cash");
  const initial = { account: "Bank A", accountId: sourceId, csv };
  const checked = await api(ledger + "/preview", initial);
  await api(ledger + "/import", { ...initial, requestId: randomUUID(), reviewVersion: checked.reviewVersion });
  const [original] = await history();
  const path = "**/api/v1/" + imports + "/" + original.id + "/change";
  const mutation = page.getByRole("region", { name: "IN-01", exact: true });
  await page.goto(screen);
  await expect(mutation).toContainText("Bank A");
  await page.getByRole("button", { name: "Riwayat impor", exact: true }).click();
  await button("Pindahkan impor").click();
  const accountPicker = dialog.getByRole("combobox", { name: "Rekening tujuan" });
  await expect(accountPicker.locator("option")).toHaveCount(2);
  await accountPicker.selectOption(targetId);
  await dialog.getByLabel("Alasan pemindahan").fill("  ");
  await expect(button("Tinjau perubahan")).toBeDisabled();
  await dialog.getByLabel("Alasan pemindahan").fill("Salah rekening");
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("Bank A → Bank B");
  await expect(dialog).toContainText(/IN-01.*85\.000.*IN-02.*15\.000/);
  await expect(button("Simpan pemindahan")).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  let first: unknown;
  await page.route(path, async route => {
    first = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("Simpan pemindahan").click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  expect(first).toEqual({ action: "move", revision: original.revision, accountId: targetId, reason: "Salah rekening",
    requestId: expect.any(String), reviewVersion: expect.any(String) });
  await page.reload();
  await page.getByRole("button", { name: "Periksa perubahan impor" }).click();
  const writes: object[] = [];
  const checks: object[] = [];
  page.on("request", req => {
    if (req.url().endsWith("/change")) writes.push(req.postDataJSON());
    if (req.url().endsWith("/change/status")) checks.push(req.postDataJSON());
  });
  await button("Periksa perubahan impor").click();
  await expect(dialog).toContainText("Impor dipindahkan.");
  expect(checks).toEqual([first]);
  expect(writes).toEqual([]);
  await dialog.getByText("Riwayat perubahan (1)").click();
  await expect(dialog.getByText("Salah rekening")).toBeVisible();
  expect(await history()).toMatchObject([{ accountId: targetId, revision: original.revision + 1, changes: [{ action: "move" }] }]);
  expect(await book()).toMatchObject({ accounts: expect.arrayContaining([
    expect.objectContaining({ id: sourceId, statement: expect.objectContaining({ balance: 500000, count: 0 }) }),
    expect.objectContaining({ id: targetId, statement: expect.objectContaining({ balance: 600000, count: 2 }) }),
  ]) });
  await button("Tutup").click();
  await expect(mutation).toContainText("Bank B");
  await page.getByRole("button", { name: "Riwayat impor", exact: true }).click();
  await button("Batalkan impor").click();
  await dialog.getByLabel("Alasan pembatalan").fill("Berkas keliru");
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText(/IN-01.*IN-02/);
  expect(await api(ledger)).toHaveLength(2);
  await page.route(path, route => route.abort("connectionreset"), { times: 1 });
  await button("Ya, batalkan impor").click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  // An older tab used sessionStorage and an untagged attempt.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith("bank-import:"))!;
    const prior = JSON.parse(localStorage.getItem(key)!);
    delete prior.kind;
    sessionStorage.setItem(key, JSON.stringify(prior));
    localStorage.removeItem(key);
  });
  await page.reload();
  await page.getByRole("button", { name: "Periksa perubahan impor" }).click();
  await button("Periksa perubahan impor").click();
  await expect(button("Kirim ulang")).toBeEnabled();
  expect(await api(ledger)).toHaveLength(2);
  expect(writes).toHaveLength(1);
  await button("Kirim ulang").click();
  await expect(dialog).toContainText("Impor dibatalkan.");
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(checks).toEqual([first, writes[0], writes[0]]);
  await expect(dialog.getByText("Riwayat perubahan (2)")).toBeVisible();
  await expect(button("Batalkan impor")).toHaveCount(0);
  expect(await history()).toMatchObject([{ cancelledAt: expect.any(String), count: 2, changes: [
    { action: "cancel", reason: "Berkas keliru" }, { action: "move", reason: "Salah rekening" },
  ] }]);
  expect(await api(ledger)).toHaveLength(0);
  await button("Tutup").click();
  await expect(mutation).toHaveCount(0);
});

test("a competing move prevents a missing cancellation from being resent after a fresh status check", async ({ page, baseURL }) => {
  const { api, sourceId, targetId, history, dialog, button } = await setup(page, baseURL!);
  const initial = { account: "Bank A", accountId: sourceId, csv };
  const checked = await api(ledger + "/preview", initial);
  await api(ledger + "/import", { ...initial, requestId: randomUUID(), reviewVersion: checked.reviewVersion });
  const [original] = await history();
  const path = imports + "/" + original.id;
  await page.goto(screen);
  await page.getByRole("button", { name: "Riwayat impor", exact: true }).click();
  await button("Batalkan impor").click();
  await dialog.getByLabel("Alasan pembatalan").fill("Berkas keliru");
  await button("Tinjau perubahan").click();
  const writes: string[] = [];
  await page.route("**/" + path + "/change", route => {
    writes.push(route.request().url());
    return route.abort("connectionreset");
  });
  await button("Ya, batalkan impor").click();
  await button("Periksa perubahan impor").click();
  await expect(button("Kirim ulang")).toBeEnabled();
  const move = { action: "move", revision: original.revision, accountId: targetId };
  const { reviewVersion } = await api(path + "/preview", move);
  await api(path + "/change", { ...move, reviewVersion, requestId: randomUUID(), reason: "Pindah ke Bank B" });
  await button("Kirim ulang").click();
  await expect(dialog).toContainText("Impor sudah berubah");
  await expect(button("Kirim ulang")).toHaveCount(0);
  await button("Tutup pemeriksaan").click();
  await expect(dialog).toContainText("Pemeriksaan ditutup");
  expect(writes).toHaveLength(1);
  expect(await api(ledger)).toHaveLength(2);
  expect(await history()).toMatchObject([{ accountId: targetId, cancelledAt: null, revision: original.revision + 1 }]);
});

test("a move with cross-account duplicates requires a fresh confirmation and rejects stale previews", async ({ page, baseURL }) => {
  const { api, sourceId, targetId, account, history, dialog, button } = await setup(page, baseURL!, "en");
  const thirdId = await account("Bank C");
  const initial = { account: "Bank A", accountId: sourceId, csv };
  const checked = await api(ledger + "/preview", initial);
  await api(ledger + "/import", { ...initial, requestId: randomUUID(), reviewVersion: checked.reviewVersion });
  const duplicate = { account: "Bank C", accountId: thirdId, csv };
  const { reviewVersion } = await api(ledger + "/preview", duplicate);
  await api(ledger + "/import", { ...duplicate, reviewVersion, acceptWarnings: true, requestId: randomUUID() });
  const batch = (await history()).find((item: { accountId: string }) => item.accountId === sourceId);
  await page.goto(screen);
  await page.getByRole("button", { name: "Import history", exact: true }).click();
  const source = dialog.getByRole("listitem").filter({ has: page.getByRole("heading", { name: /Bank A/ }) });
  await source.getByRole("button", { name: "Move import" }).click();
  await dialog.getByLabel("Destination account").selectOption(targetId);
  await dialog.getByLabel("Reason for moving").fill("Posting error");
  await button("Review changes").click();
  await expect(dialog).toContainText(/Similar entries.*IN-01.*Bank C/);
  await expect(button("Confirm move")).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await expect(button("Confirm move")).toBeEnabled();
  await button("Back").click();
  await button("Review changes").click();
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  const change = { action: "cancel", revision: batch.revision };
  const review = await api(imports + "/" + batch.id + "/preview", change);
  await api(imports + "/" + batch.id + "/change", { ...change, requestId: randomUUID(),
    reviewVersion: review.reviewVersion, reason: "Cancelled elsewhere" });
  await dialog.getByRole("checkbox").check();
  const request = page.waitForRequest("**/api/v1/" + imports + "/" + batch.id + "/change");
  await button("Confirm move").click();
  expect((await request).postDataJSON()).toMatchObject({ acceptWarnings: true, accountId: targetId });
  await expect(dialog.getByRole("alert")).toContainText("Review the entries");
  await expect(source).toContainText("Import cancelled");
  await expect(source.getByRole("button", { name: "Move import" })).toHaveCount(0);
});

test("closed and matched imports are read-only and a previous match prevents cancellation after unlinking", async ({ page, baseURL }) => {
  const { sourceId, dialog } = await setup(page, baseURL!);
  const batch = { account: "Bank A", accountId: sourceId, from: date, to: date, createdAt: null, legacy: true,
    cancelledAt: null, count: 1, currencies: ["IDR"], revision: 0, changes: [], hasHistory: false, blocked: null };
  await page.route("**/api/v1/bank-reconciliation/imports?*", route => route.fulfill({ json: {
    meta: { total: 3, page: 1, pageSize: 10 },
    data: [
      { ...batch, id: "one", references: ["FEB-1"], blocked: "linked" },
      { ...batch, id: "two", references: ["FEB-2"], blocked: "closed" },
      { ...batch, id: "three", references: ["FEB-3"], hasHistory: true },
    ],
  } }));
  await page.goto(screen);
  await page.getByRole("button", { name: "Riwayat impor", exact: true }).click();
  const line = (reference: string) => dialog.getByRole("listitem").filter({ hasText: reference });
  await expect(line("FEB-1")).toContainText("Lepaskan pencocokan");
  await expect(line("FEB-2")).toContainText("Periode ini sudah ditutup");
  await expect(line("FEB-1").getByRole("button")).toHaveCount(0);
  await expect(line("FEB-2").getByRole("button")).toHaveCount(0);
  await expect(line("FEB-3")).toContainText("Impor lama");
  await expect(line("FEB-3").getByRole("button", { name: "Batalkan impor" })).toBeDisabled();
  await expect(line("FEB-3").getByRole("button", { name: "Pindahkan impor" })).toBeEnabled();
});
