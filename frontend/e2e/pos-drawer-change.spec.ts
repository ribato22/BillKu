import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

async function setup(page: Page, baseURL: string | undefined) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Tes-Kasir-26", businessName: "Toko Melati",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const drawer = await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Laci utama", kind: "cash", currencyCode: "IDR", amount: 500000,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  await api("pos/sessions/open", { openingCash: 500000, drawerAccountId: drawer.id });
  const shift = await api("pos/sessions/active");
  const path = "pos/sessions/" + shift.id + "/drawer";
  return { api, shift, path, dialog: page.getByRole("dialog").last(),
    button: (name: string) => page.getByRole("button", { name, exact: true }) };
}

test("cash source is checked before a transfer, kept on retry and shown on correction and cancellation", async ({ page, baseURL }) => {
  const { api, path, dialog, button } = await setup(page, baseURL);
  const safe = await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Brankas", kind: "cash", currencyCode: "IDR", amount: 25000,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  await page.goto("/dashboard/pos");
  await button("Kelola uang laci").click();
  await dialog.getByLabel("Rekening asal").selectOption(safe.id);
  await dialog.getByLabel("Nominal").fill("27000");
  await dialog.getByLabel("Alasan").fill("Uang kembalian");
  await button("Tinjau pergerakan").click();
  const warning = dialog.getByRole("alert");
  await expect(warning).toContainText("Saldo kas asal tidak cukup");
  for (const amount of ["25.000", "27.000", "2.000"]) await expect(warning).toContainText(amount);
  await expect(button("Simpan pergerakan")).toHaveCount(0);
  expect(await api(path)).toHaveLength(0);

  await dialog.getByLabel("Nominal").fill("20000");
  await expect(warning).toHaveCount(0);
  const preview = page.waitForResponse("**/" + path + "/preview");
  await button("Tinjau pergerakan").click();
  await expect(dialog).toContainText(/25\.000\s*→\s*Rp\s*5\.000/);
  await expect(dialog).toContainText("520.000");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const response = await preview;
  const { sourceVersion } = (await response.json()).data;
  expect(sourceVersion).toBeTruthy();
  const submissions: object[] = [];
  await page.route("**/" + path, route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    return submissions.length === 1 ? route.abort("failed") : route.continue();
  });
  await button("Simpan pergerakan").click();
  await expect(button("Periksa pergerakan")).toBeVisible();
  await page.reload();
  await button("Periksa pergerakan").click();
  await button("Simpan ulang").click();
  await expect(button("Tutup sif")).toBeEnabled();
  const body = { ...response.request().postDataJSON(), sourceVersion };
  expect(submissions).toEqual([body, body]);
  expect(await api(path)).toHaveLength(1);
  await button("Kelola uang laci").click();
  await button("Koreksi").click();
  await dialog.getByLabel("Nominal baru").fill("27000");
  await button("Tinjau perubahan").click();
  await expect(warning).toContainText("Saldo kas asal tidak cukup");
  await expect(warning).toContainText("2.000");
  await dialog.getByLabel("Nominal baru").fill("15000");
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText(/5\.000\s*→\s*Rp\s*10\.000/);
  await dialog.getByLabel("Alasan perubahan").fill("Hitung ulang");
  await button("Simpan koreksi").click();
  await expect(dialog).toContainText("Dikoreksi");
  await button("Batalkan mutasi").click();
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText(/10\.000\s*→\s*Rp\s*25\.000/);
});

test("supervisor checks cash availability without seeing the other drawer's balance", async ({ page, baseURL }) => {
  const { api, dialog, button } = await setup(page, baseURL);
  const account = (name: string, amount: number) => api("reports/opening-balances", {
    requestId: randomUUID(), account: name, kind: "cash", currencyCode: "IDR", amount,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  const safe = await account("Brankas", 37000);
  const till = await account("Laci dua", 10000);
  const email = randomUUID() + "@example.test";
  const invite = await api("team/invite", { email, role: "supervisor" });
  const token = new URLSearchParams(invite.invitePath.split("#")[1]).get("token");
  const login = await page.request.post("/api/v1/auth/accept-invite", { data: { email, password: "Tes-Kasir-26", token } });
  expect(login.ok()).toBe(true);
  await page.goto("/dashboard/pos");
  await page.getByLabel("Uang awal").fill("10000");
  await page.getByLabel("Akun kas laci").selectOption(till.id);
  await button("Buka sif").click();
  await button("Kelola uang laci").click();
  await dialog.getByLabel("Rekening asal").selectOption(safe.id);
  await dialog.getByLabel("Alasan").fill("Tambahan");
  await dialog.getByLabel("Nominal").fill("40000");
  await button("Tinjau pergerakan").click();
  await expect(dialog.getByRole("alert")).toContainText("Saldo kas asal tidak cukup");
  await expect(dialog.getByRole("alert")).not.toContainText(/37\.000|3\.000/);
  await dialog.getByLabel("Nominal").fill("20000");
  await button("Tinjau pergerakan").click();
  await expect(dialog).toContainText("30.000");
  await expect(dialog).not.toContainText(/37\.000|17\.000/);
  await button("Simpan pergerakan").click();
  await expect(dialog.getByRole("list")).toContainText("Tambahan");
});

test("owner recovers a drawer correction once and reviews the variance before cancelling a closed shift expense", async ({ page, baseURL }) => {
  const { api, shift, path, dialog, button } = await setup(page, baseURL);
  const row = await api(path, {
    requestId: randomUUID(), expectedVersion: shift.shiftVersion, kind: "expense", amount: 150000, reason: "Ongkir",
  });
  await page.goto("/dashboard/pos");
  await button("Kelola uang laci").click();
  await button("Koreksi").click();
  await dialog.getByLabel("Nominal baru").fill("15000");
  await dialog.getByLabel("Keterangan baru").fill("Ongkir toko");
  await button("Tinjau perubahan").click();
  for (const amount of ["350.000", "485.000"]) await expect(dialog).toContainText(amount);
  await expect(button("Simpan koreksi")).toBeDisabled();
  await dialog.getByLabel("Alasan perubahan").fill("Salah satu nol");
  let count = 0;
  const change = "**/" + path + "/" + row.id + "/change";
  await page.route(change, async route => {
    count++;
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("failed");
  });
  await button("Simpan koreksi").click();
  await expect(button("Periksa perubahan laci")).toBeVisible();
  await page.reload();
  await expect(button("Tutup sif")).toBeDisabled();
  await button("Periksa perubahan laci").click();
  await expect(button("Tutup sif")).toBeEnabled();
  expect(count).toBe(1);
  await page.unroute(change);
  const updated = await api("pos/sessions/active");
  expect(updated).toMatchObject({ cashExpense: 15000, expectedCash: 485000 });
  await api("pos/sessions/" + shift.id + "/close", {
    expectedVersion: updated.shiftVersion, closingCash: 485000, expectedTotalTx: 0,
  });
  await page.reload();
  await button("Riwayat").click();
  await dialog.getByText("Riwayat uang laci", { exact: true }).click();
  await expect(dialog).toContainText("Ongkir toko");
  await button("Batalkan mutasi").click();
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("Selisih");
  await expect(dialog).toContainText("500.000");
  await dialog.getByLabel("Alasan perubahan").fill("Dibayar langsung oleh pemasok");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await button("Konfirmasi pembatalan").click();
  await expect(dialog.getByText("Dibatalkan", { exact: true })).toBeVisible();
  await expect(button("Koreksi")).toHaveCount(0);
  await dialog.getByText(/Riwayat perubahan/).click();
  await expect(dialog.getByText("Salah satu nol", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Dibayar langsung oleh pemasok", { exact: true })).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await api("pos/sessions"))[0]).toMatchObject({ closingCash: 485000, expectedCash: 500000, difference: -15000 });
  expect((await api(path))[0]).toMatchObject({ id: row.id, revision: 2, cancelledAt: expect.any(String) });
});

test("retrying a missed deposit correction reuses the reviewed destination and leaves drawer cash unchanged", async ({ page, baseURL }) => {
  const { api, shift, path, dialog, button } = await setup(page, baseURL);
  const bank = (account: string) => api("reports/opening-balances", {
    requestId: randomUUID(), account, kind: "bank", currencyCode: "IDR", amount: 0,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  const first = await bank("Rekening lama");
  const second = await bank("Rekening tujuan baru");
  const body = { requestId: randomUUID(), expectedVersion: shift.shiftVersion, kind: "deposit", amount: 100000,
    reason: "Setoran siang", counterAccountId: first.id };
  const row = await api(path, body);
  await page.goto("/dashboard/pos");
  await button("Kelola uang laci").click();
  await button("Koreksi").click();
  await expect(button("Tinjau perubahan")).toBeDisabled();
  const select = dialog.getByLabel("Rekening tujuan");
  await expect(select).toHaveValue(first.id);
  await expect(select).not.toContainText("Laci utama");
  await select.selectOption(second.id);
  await button("Tinjau perubahan").click();
  await expect(dialog).toContainText("Rekening lama");
  await expect(dialog).toContainText("Rekening tujuan baru");
  await dialog.getByLabel("Alasan perubahan").fill("Salah tujuan");
  const requests: object[] = [];
  await page.route("**/" + path + "/" + row.id + "/change", route => {
    requests.push(route.request().postDataJSON());
    return requests.length === 1 ? route.abort("failed") : route.continue();
  });
  await button("Simpan koreksi").click();
  await button("Periksa perubahan laci").click();
  await expect(button("Simpan ulang")).toBeVisible();
  const key = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith("pos-drawer-change:")));
  expect(key).toBeTruthy();
  await button("Simpan ulang").click();
  await expect(button("Tutup sif")).toBeEnabled();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect((await api(path))[0]).toMatchObject({ revision: 1, counterAccountId: second.id });
  expect((await api("pos/sessions/active")).expectedCash).toBe(400000);

  // Another browser may still hold the original deposit even after the owner's correction.
  await page.evaluate(({ key, item }) => localStorage.setItem(key, JSON.stringify(item)), {
    key: key!.replace("pos-drawer-change:", "pos-drawer:"),
    item: { sessionId: shift.id, currencyCode: "IDR", currencyMinorUnit: 0, body },
  });
  await page.reload();
  await button("Periksa pergerakan").click();
  await expect(button("Tutup sif")).toBeEnabled();
  expect(await api(path)).toHaveLength(1);
});
