import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

async function setup(page: Page, baseURL: string, usd = false) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: usd ? "en" : "id", url: baseURL }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Cash-BillKu-test", businessName: "Toko Hitung",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const currencyCode = usd ? "USD" : "IDR";
  const date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const account = (name: string, kind: string) => api("reports/opening-balances", {
    requestId: randomUUID(), account: name, date, currencyCode, kind, amount: 100000,
  });
  const drawer = await account("Laci", "cash");
  await account("Bank", "bank");
  if (!usd) {
    const shift = await api("pos/sessions/open", { openingCash: 70000, drawerAccountId: drawer.id });
    await api("pos/sessions/" + shift.id + "/close", { closingCash: 70000, expectedVersion: shift.shiftVersion, expectedTotalTx: 0 });
  }
  const path = "reports/cash-counts/" + drawer.id;
  const url = "/dashboard/reports/balance-sheet?currencyCode=" + currencyCode;
  await page.goto(url);
  await page.getByRole("button", { name: usd ? /Cash book/ : /Buku kas/ }).click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const open = button(usd ? "Cash count reconciliation" : "Rekonsiliasi kas fisik");
  await expect(open).toHaveCount(1);
  await open.click();
  return { dialog, button, open, url, path, read: () => api(path), drawer, api };
}

test("physical cash reconciles the book and counted shift, checks a lost response, corrects and cancels once", async ({ page, baseURL }) => {
  const { button, open, dialog, path, read } = await setup(page, baseURL!);
  await expect(dialog).toContainText(/Saldo buku.*100\.000/);
  await expect(dialog).toContainText(/Kas tersedia.*70\.000/);
  await expect(dialog).toContainText("Tutup sif terakhir");
  await expect(dialog).toContainText("WIB");
  const amount = dialog.getByLabel("Kas fisik sekarang");
  const reason = dialog.getByLabel("Alasan", { exact: true });
  await amount.fill("85000");
  await button("Tinjau hitungan").click();
  await expect(dialog).toContainText(/Penyesuaian buku.*-Rp\s*15\.000/);
  await expect(dialog).toContainText(/Saldo setelahnya.*85\.000/);
  const save = button("Simpan hitungan");
  await expect(save).toBeDisabled();
  await reason.fill("Hasil hitung akhir");
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  let writes = 0;
  await page.route("**/api/v1/" + path, async route => {
    if (route.request().method() !== "POST") return route.continue();
    writes++;
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  });
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
  await page.goto("/dashboard");
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  await center.getByRole("link", { name: /Rekonsiliasi kas fisik/ }).click();
  await button("Periksa hitungan").click();
  await expect(open).toBeVisible();
  expect(writes).toBe(1);
  await page.unroute("**/api/v1/" + path);
  expect(await read()).toMatchObject({ book: 85000, expected: 85000, history: [{ action: "count" }] });
  await open.click();
  await dialog.getByText(/Riwayat transaksi/).click();
  await expect(dialog).toContainText("Penyesuaian kas");
  await button("Koreksi hitungan").click();
  await amount.fill("87000");
  await button("Tinjau koreksi").click();
  await reason.fill("Koin tambahan");
  await button("Simpan koreksi").click();
  await open.click();
  await button("Batalkan hitungan").click();
  await button("Tinjau pembatalan").click();
  await expect(dialog).toContainText(/Saldo setelahnya.*100\.000/);
  await expect(dialog).toContainText(/Kas tersedia setelahnya.*70\.000/);
  await reason.fill("Hitungan keliru");
  await button("Ya, batalkan hitungan").click();
  await open.click();
  await dialog.getByText(/Riwayat hitungan/).click();
  for (const note of ["Hasil hitung akhir", "Koin tambahan", "Hitungan keliru"]) await expect(dialog.getByText(note)).toBeVisible();
  await expect(button("Batalkan hitungan")).toHaveCount(0);
  expect(await read()).toMatchObject({ book: 100000, history: [{ action: "cancel" }, { action: "correct" }, { action: "count" }] });
});

test("a cash movement after preview rejects the stale count and clears only its pending attempt", async ({ page, baseURL }) => {
  const { api, drawer, dialog, button, read } = await setup(page, baseURL!);
  await dialog.getByLabel("Kas fisik sekarang").fill("75000");
  await button("Tinjau hitungan").click();
  await dialog.getByLabel("Alasan", { exact: true }).fill("Hitungan ulang");
  await api("expenses", { idempotencyKey: randomUUID(), description: "Parkir", categoryType: "operational",
    cashAccountId: drawer.id, date: new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10), amount: 1000, currencyCode: "IDR" });
  await button("Simpan hitungan").click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(button("Simpan hitungan")).toHaveCount(0);
  expect(await read()).toMatchObject({ book: 99000, expected: 69000, history: [] });
  await page.reload();
  await expect(page.getByRole("button", { name: /Buku kas/ })).toBeVisible();
});

test("missing USD cash count requires explicit retry with exactly the reviewed cents", async ({ page, baseURL }) => {
  const { dialog, button, open, path, read } = await setup(page, baseURL!, true);
  const amount = dialog.getByLabel("Cash counted now");
  await amount.fill("999.999");
  await expect(button("Review count")).toBeDisabled();
  await amount.fill("999.99");
  await button("Review count").click();
  await expect(dialog).toContainText(/Book adjustment.*-US\$\s*0,01/);
  await dialog.getByLabel("Reason", { exact: true }).fill("Counted twice");
  const posts: object[] = [];
  await page.route("**/api/v1/" + path, route => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push(route.request().postDataJSON());
    return posts.length === 1 ? route.abort("failed") : route.continue();
  });
  await button("Save count").click();
  await expect(dialog.getByRole("alert")).toContainText("unknown");
  await page.reload();
  await page.getByRole("button", { name: "Check count", exact: true }).click();
  await button("Check count").click();
  await expect(button("Resend")).toBeVisible();
  expect(posts).toHaveLength(1);
  await button("Resend").click();
  await expect(open).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[0]).toMatchObject({ actual: 99999, action: "count" });
  expect(posts[1]).toEqual(posts[0]);
  expect(await read()).toMatchObject({ book: 99999, expected: 99999, history: [{ action: "count" }] });
});
