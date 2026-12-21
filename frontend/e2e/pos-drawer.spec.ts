import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

test("drawer links a cash account, posts four kinds of movement once and balances on closing", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Tes-Kasir-26", businessName: "Toko Kenanga",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const res = await page.request.fetch("/api/v1/" + path, { headers, data, method: data ? "POST" : "GET" });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const account = (account: string, kind: string, amount: number) => api("reports/opening-balances", {
    requestId: randomUUID(), account, kind, currencyCode: "IDR", amount,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  const drawer = await account("Laci utama", "cash", 10000);
  const safe = await account("Brankas", "cash", 100000);
  const bank = await account("Bank", "bank", 0);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  await page.goto("/dashboard/pos");
  await page.getByLabel("Uang awal").fill("10000");
  const picker = page.getByLabel("Akun kas laci");
  await picker.selectOption(drawer.id);
  await expect(picker).not.toContainText("Bank");
  await button("Buka sif").click();
  await button("Kelola uang laci").click();
  const shift = await api("pos/sessions/active");
  expect(shift.drawerAccountId).toBe(drawer.id);
  const path = "pos/sessions/" + shift.id + "/drawer";
  const kind = dialog.getByLabel("Jenis pergerakan");
  const amount = dialog.getByLabel("Nominal");
  const note = dialog.getByLabel("Alasan");
  async function move(type: string, value: number, reason: string, target?: string) {
    await kind.selectOption(type);
    await amount.fill(String(value));
    await note.fill(reason);
    if (target) await dialog.getByLabel(/Rekening (asal|tujuan)/).selectOption(target);
    await button("Tinjau pergerakan").click();
    await expect(dialog).toContainText(reason);
    await button("Simpan pergerakan").click();
  }
  await kind.selectOption("out");
  await dialog.getByLabel("Rekening tujuan").selectOption(safe.id);
  await expect(dialog.getByLabel("Rekening tujuan")).not.toContainText("Laci utama");
  await expect(dialog.getByLabel("Rekening tujuan")).not.toContainText("Bank");
  await amount.fill("10001");
  await note.fill("Terlalu besar");
  await expect(button("Tinjau pergerakan")).toBeDisabled();
  await move("in", 40000, "Tambah uang kecil", safe.id);
  await expect(dialog.getByRole("list")).toContainText("Tambah uang kecil");
  await move("out", 5000, "Kembali ke brankas", safe.id);
  await expect(dialog.getByRole("list")).toContainText("Kembali ke brankas");
  await move("deposit", 20000, "Setoran siang", bank.id);
  await expect(dialog.getByRole("list")).toContainText("Setoran siang");
  let submissions = 0;
  await page.route("**/" + path, async route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("failed");
  });
  await move("expense", 2000, "Biaya parkir");
  await expect(button("Periksa pergerakan")).toBeVisible();
  await page.reload();
  await expect(button("Tutup sif")).toBeDisabled();
  await button("Periksa pergerakan").click();
  await expect(button("Tutup sif")).toBeEnabled();
  expect(submissions).toBe(1);
  expect(await api(path)).toHaveLength(4);
  expect(await api("pos/sessions/active")).toMatchObject({ expectedCash: 23000, totalSales: 0, totalTx: 0 });
  await button("Tutup sif").click();
  for (const value of ["40.000", "5.000", "20.000", "2.000", "23.000"]) await expect(dialog).toContainText(value);
  await page.getByLabel("Uang akhir").fill("23000");
  await button("Konfirmasi tutup sif").click();
  await expect(button("Buka sif")).toBeVisible();
  expect((await api("pos/sessions"))[0]).toMatchObject({ closingCash: 23000, difference: 0 });
  await button("Riwayat").click();
  await dialog.getByText("Riwayat uang laci", { exact: true }).click();
  await expect(dialog.getByRole("list")).toContainText("Biaya parkir");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("owner can count a revoked cashier’s drawer without closing the owner's shift", async ({ page, request, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const password = "Tes-Kasir-26";
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password, businessName: "Toko Cempaka",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  const ownerShift = await page.request.post("/api/v1/pos/sessions/open", { headers, data: { openingCash: 25000 } });
  expect(ownerShift.ok()).toBe(true);
  const email = randomUUID() + "@example.test";
  const invite = await page.request.post("/api/v1/team/invite", { headers, data: { email, role: "cashier" } });
  expect(invite.ok()).toBe(true);
  const token = new URLSearchParams((await invite.json()).data.invitePath.split("#")[1]).get("token");
  const member = await request.post("/api/v1/auth/accept-invite", { data: { email, password, token } });
  expect(member.ok()).toBe(true);
  const cashier = { Authorization: "Bearer " + (await member.json()).data.accessToken };
  const opened = await request.post("/api/v1/pos/sessions/open", { headers: cashier, data: { openingCash: 12000 } });
  expect(opened.ok()).toBe(true);
  const staffId = (await opened.json()).data.id;
  const list = await page.request.get("/api/v1/team", { headers });
  const row = (await list.json()).data.find((item: { user: { email: string } }) => item.user.email === email);
  expect((await page.request.delete("/api/v1/team/" + row.id, { headers })).ok()).toBe(true);

  await page.goto("/dashboard/pos");
  await page.getByRole("button", { name: "Riwayat", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Tutup sif staf", exact: true });
  await expect(close).toHaveCount(1);
  await close.click();
  await expect(dialog).toContainText(email);
  await expect(dialog).toContainText("12.000");
  const confirm = dialog.getByRole("button", { name: "Konfirmasi tutup sif staf" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Uang akhir").fill("11500");
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Alasan selisih akhir").fill("Kurang lima ratus saat dihitung");
  await confirm.click();
  await expect(dialog).toContainText("Sif staf ditutup");
  await expect(close).toHaveCount(0);
  const sessions = await page.request.get("/api/v1/pos/sessions", { headers });
  expect((await sessions.json()).data).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: staffId, closingCash: 11500, difference: -500, closingReason: "Kurang lima ratus saat dihitung" }),
    expect.objectContaining({ id: (await ownerShift.json()).data.id, closedAt: null }),
  ]));
});
