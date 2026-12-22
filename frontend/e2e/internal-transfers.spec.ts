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
  const request = page.context().request;
  const api = async (path: string, data?: object) => {
    const res = await request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  };
  const account = async (name: string, amount: number, kind = "bank", date = day(-1)) => (await api(balances, {
    requestId: randomUUID(), date, kind, account: name, amount, currencyCode: "IDR",
  })).id;
  const statement = async (name: string, entries: [string, number][], date = day()) => api("bank-reconciliation/import", {
    account: name, mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain", defaultCurrency: "IDR", includeOutgoing: true,
      columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
    csv: ["date,reference,description,amount,currency", ...entries.map(([ref, amount]) =>
      [date, ref, "Transfer", amount, "IDR"].join(","))].join("\n"),
  });
  const open = async () => {
    await page.goto("/dashboard/reports/balance-sheet");
    await page.getByRole("button", { name: /Buku kas/ }).click();
    await page.getByRole("button", { name: "Transfer antar rekening" }).click();
    return page.getByRole("dialog");
  };
  return { api, account, statement, open };
}

async function reopenTransfer(page: Page, closeOriginal = true) {
  const context = page.context();
  if (closeOriginal) await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/dashboard/reports/balance-sheet");
  await reopened.getByRole("button", { name: "Periksa transfer" }).click();
  const dialog = reopened.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Periksa transfer" })).toBeVisible();
  return { reopened, dialog };
}

test("manual cash source includes the fee, preserves the check on retry and rechecks corrections", async ({ page, baseURL }) => {
  const { api, account, open } = await setup(page, baseURL!);
  const sourceId = await account("Laci", 100000, "cash");
  const targetId = await account("Bank toko", 0);
  const shift = await api("pos/sessions/open", { openingCash: 70000, drawerAccountId: sourceId });
  await api("pos/sessions/" + shift.id + "/close", { closingCash: 70000, expectedVersion: shift.shiftVersion, expectedTotalTx: 0 });
  const dialog = await open();
  const next = dialog.getByRole("button", { name: "Tinjau transfer" });
  await dialog.getByLabel("Rekening asal").selectOption(sourceId);
  await dialog.getByLabel("Rekening tujuan").selectOption(targetId);
  await dialog.getByLabel("Nominal transfer").fill("70000");
  await dialog.getByLabel("Biaya administrasi").fill("2500");
  await next.click();
  const warning = dialog.getByRole("alert");
  await expect(warning).toContainText("Saldo kas tidak cukup");
  for (const value of ["Laci", "70.000", "72.500", "2.500", "Rekonsiliasi kas fisik"]) await expect(warning).toContainText(value);
  const confirm = dialog.getByRole("button", { name: "Konfirmasi transfer" });
  await expect(confirm).toHaveCount(0);
  expect((await api(endpoint + "?currencyCode=IDR")).history).toHaveLength(0);
  await dialog.getByLabel("Nominal transfer").fill("60000");
  await expect(warning).toHaveCount(0);
  const preview = page.waitForResponse("**/api/v1/" + endpoint + "/preview");
  await next.click();
  await expect(dialog.getByRole("region", { name: "Kas tersedia" })).toContainText(/Laci.*70\.000.*7\.500/);
  await expect(dialog).toContainText(/Saldo buku.*100\.000.*37\.500/);
  await expect(confirm).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const response = await preview;
  const { sourceVersion } = (await response.json()).data;
  expect(sourceVersion).toMatch(/^[a-f0-9]{64}$/);
  const posts: object[] = [];
  page.context().on("request", req => {
    if (req.method() === "POST" && req.url().endsWith(endpoint)) posts.push(req.postDataJSON());
  });
  await page.route("**/api/v1/" + endpoint, route => route.abort("connectionreset"), { times: 1 });
  await confirm.click();
  await expect(warning).toContainText("belum diketahui");
  const { dialog: recovered } = await reopenTransfer(page);
  const button = (name: string) => recovered.getByRole("button", { name, exact: true });
  await button("Periksa transfer").click();
  await button("Kirim ulang").click();
  await button("Transfer antar rekening").click();
  const body = { ...response.request().postDataJSON(), sourceVersion };
  expect(posts).toEqual([body, body]);
  await button("Riwayat").click();
  await button("Koreksi transfer").click();
  await recovered.getByLabel("Nominal transfer").fill("69000");
  await recovered.getByLabel("Alasan koreksi").fill("Salah nominal");
  await button("Tinjau koreksi").click();
  await expect(recovered.getByRole("alert")).toContainText("Saldo kas tidak cukup");
  await expect(recovered.getByRole("alert")).toContainText("1.500");
  await recovered.getByLabel("Nominal transfer").fill("55000");
  await button("Tinjau koreksi").click();
  await expect(recovered.getByRole("region", { name: "Kas tersedia" })).toContainText(/7\.500.*12\.500/);
  await expect(recovered).toContainText(/Saldo buku.*37\.500.*42\.500/);
  await button("Simpan koreksi").click();
  await button("Transfer antar rekening").click();
  await button("Riwayat").click();
  await button("Batalkan transfer").click();
  await recovered.getByLabel("Alasan pembatalan").fill("Transfer dibatalkan");
  await button("Tinjau pembatalan").click();
  await expect(recovered.getByRole("region", { name: "Kas tersedia" })).toContainText(/12\.500.*70\.000/);
});

test("mobile transfer to cash debits one fee after a lost response and a new tab", async ({ page, baseURL }) => {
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

  let key = "";
  await page.route("**/api/v1/" + endpoint, async route => {
    key = route.request().postDataJSON().requestId;
    const res = await route.fetch();
    expect(res.ok()).toBe(true);
    await res.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  const actions: string[] = [];
  page.context().on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.includes(endpoint + "/requests/") || (path.endsWith(endpoint) && req.method() === "POST")) {
      actions.push(req.method() + " " + path);
    }
  });
  const context = page.context();
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/dashboard/reports/balance-sheet?currencyCode=USD&review=transfer");
  await expect(reopened.getByRole("combobox")).toHaveValue("USD");
  await expect(reopened.getByRole("dialog")).toHaveCount(0);
  await reopened.goto("/dashboard");
  const review = reopened.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await review.getByRole("link", { name: /Transfer internal/i }).click();
  const recovered = reopened.getByRole("dialog");
  await expect(recovered).toContainText("IDR");
  await expect(recovered.getByRole("button", { name: "Periksa transfer" })).toBeEnabled();
  expect(actions).toEqual([]);
  await recovered.getByRole("button", { name: "Periksa transfer" }).click();
  await expect(recovered.getByRole("region", { name: "Rekening Toko" })).toContainText(/897\.500/);
  await expect(recovered.getByRole("region", { name: "Laci" })).toContainText(/100\.000/);
  expect(actions).toEqual(["GET /api/v1/" + endpoint + "/requests/" + key]);
  await reopened.keyboard.press("Escape");
  await expect(reopened).not.toHaveURL(/review=transfer/);
  await expect(reopened.getByRole("button", { name: /Buku kas/ })).toBeVisible();
  await expect(recovered).toHaveCount(0);
  expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: 997500, difference: 0 });
  expect((await api(endpoint + "?currencyCode=IDR")).history).toMatchObject([{ sourceId, targetId, amount: 100000, fee: 2500 }]);
});

for (const action of ["Kirim ulang", "Buang draf"]) {
  test("missing transfer requires an explicit choice in a new tab — " + action, async ({ page, baseURL }) => {
    const { api, account, open } = await setup(page, baseURL!);
    const sourceId = await account("Asal", 500000);
    const targetId = await account("Tujuan", 50000);
    const dialog = await open();
    await dialog.getByLabel("Rekening asal").selectOption(sourceId);
    await dialog.getByLabel("Rekening tujuan").selectOption(targetId);
    await dialog.getByLabel("Nominal transfer").fill("100000");
    await dialog.getByLabel("Biaya administrasi").fill("2500");
    await dialog.getByRole("button", { name: "Tinjau transfer" }).click();
    const posts: { requestId: string }[] = [];
    page.context().on("request", req => {
      if (req.method() === "POST" && req.url().endsWith(endpoint)) posts.push(req.postDataJSON());
    });
    await page.route("**/api/v1/" + endpoint, route => route.abort("connectionreset"), { times: 1 });
    await dialog.getByRole("button", { name: "Konfirmasi transfer" }).click();
    await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
    const { reopened, dialog: recovered } = await reopenTransfer(page);
    const check = recovered.getByRole("button", { name: "Periksa transfer" });
    const submit = recovered.getByRole("button", { name: action, exact: true });
    const lookup = "**/api/v1/" + endpoint + "/requests/" + posts[0].requestId;
    await reopened.route(lookup, route => route.abort("connectionreset"), { times: 1 });
    await check.click();
    await expect(check).toBeEnabled();
    await expect(submit).toHaveCount(0);
    const read = reopened.waitForRequest(lookup);
    await check.click();
    expect((await read).method()).toBe("GET");
    await expect(submit).toBeEnabled();
    expect(posts).toHaveLength(1);
    expect((await api(endpoint + "?currencyCode=IDR")).history).toHaveLength(0);
    const stale = action === "Buang draf" ? await reopenTransfer(reopened, false) : null;
    if (stale) {
      await stale.dialog.getByRole("button", { name: "Periksa transfer" }).click();
      await expect(stale.dialog.getByRole("button", { name: "Kirim ulang" })).toBeEnabled();
      reopened.once("dialog", prompt => prompt.accept());
    }
    await submit.click();
    await expect(recovered.getByRole("button", { name: "Transfer antar rekening" })).toBeVisible();
    if (stale) {
      await stale.dialog.getByRole("button", { name: "Kirim ulang" }).click();
      await expect(stale.dialog.getByRole("button", { name: "Transfer antar rekening" })).toBeVisible();
      await expect(stale.dialog.getByRole("region", { name: "Asal" })).toContainText(/500\.000/);
    }
    await reopened.reload();
    await expect(reopened.getByRole("button", { name: /Buku kas/ })).toBeVisible();
    const resent = action === "Kirim ulang";
    expect(posts).toHaveLength(resent ? 2 : 1);
    if (resent) expect(posts[1]).toEqual(posts[0]);
    expect((await api(endpoint + "?currencyCode=IDR")).history).toHaveLength(resent ? 1 : 0);
    expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: resent ? 547500 : 550000, difference: 0 });
  });
}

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

for (const existing of [false, true]) {
  test("cross-date internal transfer " + (existing ? "keeps the original book date" : "recovers the selected pair across months"),
    async ({ page, baseURL }) => {
      const { api, account, statement, open } = await setup(page, baseURL!);
      const sourceId = await account("Utama", 500000, "bank", "2026-06-01");
      const targetId = await account("Cabang", 0, "bank", "2026-06-01");
      const outgoingDate = "2026-06-30";
      const incomingDate = "2026-07-03";
      const date = existing ? "2026-07-01" : outgoingDate;
      const transfer = { sourceId, targetId, amount: 100000, fee: 2500, date };
      const original = existing ? await api(endpoint, { ...transfer, requestId: randomUUID() }) : null;
      await statement("Utama", [["KELUAR", -102500]], outgoingDate);
      await statement("Cabang", [["MASUK", 100000]], incomingDate);

      let dialog = await open();
      const pair = dialog.getByRole("region", { name: "KELUAR → MASUK" });
      const dates = async (area: typeof dialog) => {
        await expect(area).toContainText(/Mutasi keluar.*30 Jun 2026/);
        await expect(area).toContainText(/Mutasi masuk.*3 Jul 2026/);
        await expect(area).toContainText(existing ? /Tanggal buku.*1 Jul 2026/ : /Tanggal buku.*30 Jun 2026/);
      };
      await dates(pair);
      await pair.getByRole("button", { name: "Pilih pasangan" }).click();
      await dates(dialog);
      await expect(dialog).toContainText(/Nominal transfer.*100\.000/);
      await expect(dialog).toContainText(/Biaya administrasi.*2\.500/);
      if (existing) await expect(dialog).toContainText("Saldo dan biaya tetap sama");
      expect((await api(endpoint + "?currencyCode=IDR")).history).toHaveLength(existing ? 1 : 0);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const confirm = dialog.getByRole("button", { name: "Konfirmasi transfer" });
      await expect(confirm).toBeInViewport({ ratio: 1 });
      const posts: Record<string, unknown>[] = [];
      page.context().on("request", req => {
        if (req.method() === "POST" && req.url().endsWith(endpoint)) posts.push(req.postDataJSON());
      });
      if (!existing) await page.route("**/api/v1/" + endpoint, route => route.abort("connectionreset"), { times: 1 });
      await confirm.click();
      if (!existing) {
        await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
        dialog = (await reopenTransfer(page)).dialog;
        await dialog.getByRole("button", { name: "Periksa transfer" }).click();
        await dates(dialog);
        await dialog.getByRole("button", { name: "Kirim ulang", exact: true }).click();
      }
      await expect(dialog.getByRole("region", { name: "Utama" })).toContainText("0 belum dicocokkan");
      await expect(dialog.getByRole("region", { name: "Cabang" })).toContainText("0 belum dicocokkan");
      expect(posts).toHaveLength(existing ? 1 : 2);
      expect(posts[0]).toMatchObject({ ...transfer, pairVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(posts[0]).not.toHaveProperty("outgoingDate");
      expect(posts[0]).not.toHaveProperty("incomingDate");
      if (existing) expect(posts[0].existingId).toBe(original.id);
      else expect(posts[1]).toEqual(posts[0]);
      expect(await api(balances + "?currencyCode=IDR")).toMatchObject({ cash: 497500, difference: 0 });
      expect((await api(endpoint + "?currencyCode=IDR")).history).toMatchObject([{
        ...transfer, ...(existing && { id: original.id }), paired: true, outgoingDate, incomingDate,
      }]);
      await dialog.getByRole("button", { name: "Transfer antar rekening" }).click();
      await dialog.getByRole("button", { name: "Riwayat" }).click();
      await dates(dialog);
    });
}
