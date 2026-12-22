import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

async function fixture(page: Page, baseURL: string, openingCash = 100000, closingCash = 98000) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const password = "Tes-Kasir-26";
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Kedai", password,
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { headers, data, method });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const account = (account: string, amount = 100000) => api("reports/opening-balances", {
    requestId: randomUUID(), account, kind: "cash", currencyCode: "IDR", amount,
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  });
  const drawer = await account("Laci meja depan", openingCash);
  const spare = await account("Laci meja belakang");
  const prior = await api("pos/sessions/open", { openingCash, drawerAccountId: drawer.id });
  await api("pos/sessions/" + prior.id + "/close", {
    closingCash, closingReason: closingCash !== openingCash ? "Koin tertinggal" : undefined,
    expectedVersion: prior.shiftVersion, expectedTotalTx: 0,
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const picker = page.getByLabel("Akun kas laci");
  return { api, button, picker, prior, drawer, spare };
}

async function depositBetweenShifts(page: Page, baseURL: string) {
  const { api, button, picker, drawer } = await fixture(page, baseURL, 500000, 500000);
  const date = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const bank = await api("reports/opening-balances", {
    requestId: randomUUID(), account: "Bank pemilik", kind: "bank", currencyCode: "IDR", amount: 0, date,
  });
  await api("reports/internal-transfers", { sourceId: drawer.id, targetId: bank.id,
    requestId: randomUUID(), date, amount: 400000, fee: 0 });
  await page.goto("/dashboard/pos");
  const cash = page.getByLabel("Uang awal");
  await cash.fill("100000");
  await picker.selectOption(drawer.id);
  const details = page.getByRole("region", { name: "Mutasi antarsif" });
  await expect(details).toContainText(/Transfer keluar.*400\.000/);
  await expect(details).toContainText(/Uang awal seharusnya\s*Rp\s?100\.000/);
  return { api, button, date, drawer, cash, details, open: button("Buka sif"),
    confirm: page.getByRole("checkbox", { name: /Saya sudah memeriksa mutasi/ }) };
}

test("the first shift compares the last physical count and later movements, and keeps their origin in history",
  async ({ page, baseURL }) => {
    const { api, button, picker, spare } = await fixture(page, baseURL!, 100000, 100000);
    const path = "reports/cash-counts/" + spare.id;
    const count = { action: "count", actual: 80000 };
    const { reviewVersion } = await api(path + "/preview", count);
    await api(path, { ...count, requestId: randomUUID(), reviewVersion, reason: "Catatan pribadi pemilik" });
    await page.goto("/dashboard/pos");
    await page.getByLabel("Uang awal").fill("80000");
    await picker.selectOption(spare.id);
    await expect(page.getByText("Hitungan kas fisik terakhir", { exact: true })).toBeVisible();
    await expect(page.getByText("Uang akhir sif sebelumnya")).toHaveCount(0);
    await expect(page.getByLabel("Alasan selisih awal")).toHaveCount(0);
    const open = button("Buka sif");
    await expect(open).toBeEnabled();
    const date = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    await api("expenses", { idempotencyKey: randomUUID(), description: "Biaya pribadi", categoryType: "operational",
      cashAccountId: spare.id, date, amount: 5000, currencyCode: "IDR" });
    const stale = page.waitForResponse(res => res.url().endsWith("/pos/sessions/open") && res.status() === 409);
    await open.click();
    await stale;
    const movements = page.getByRole("region", { name: "Mutasi sejak hitung kas" });
    await expect(movements).toContainText(/Pengeluaran.*5\.000/);
    await expect(movements).toContainText(/Uang awal seharusnya\s*Rp\s?75\.000/);
    await page.getByLabel("Uang awal").fill("74000");
    await page.getByRole("checkbox", { name: /Saya sudah memeriksa mutasi/ }).check();
    await expect(open).toBeDisabled();
    await page.getByLabel("Alasan selisih awal").fill("Selisih saat hitung ulang");
    await expect(page.locator("body")).not.toContainText("pribadi");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await open.click();
    await expect(button("Tutup sif")).toBeVisible();
    const active = await api("pos/sessions/active");
    expect(active).toMatchObject({ previousSessionId: null, previousCash: 80000, expectedOpeningCash: 75000,
      openingDifference: -1000, expectedCash: 74000, cashExpense: 0 });
    await button("Tutup sif").click();
    await page.getByLabel("Uang akhir").fill("74000");
    await button("Konfirmasi tutup sif").click();
    await expect(open).toBeVisible();
    await button("Riwayat").click();
    const history = page.getByRole("dialog");
    await expect(history).toContainText(/Hitungan kas fisik terakhir.*80\.000/);
    await expect(history).toContainText(/Uang awal seharusnya\s*Rp\s?75\.000/);
    await expect(history).toContainText("Selisih saat hitung ulang");
    await expect(history).not.toContainText("pribadi");
  });

test("a physical count between shifts shows the drawer change separately from the book adjustment",
  async ({ page, baseURL }) => {
    const { api, button, picker, drawer } = await fixture(page, baseURL!, 100000, 98000);
    const path = "reports/cash-counts/" + drawer.id;
    const count = { action: "count", actual: 99000 };
    const { reviewVersion } = await api(path + "/preview", count);
    await api(path, { ...count, requestId: randomUUID(), reviewVersion, reason: "Catatan pribadi pemilik" });
    await page.goto("/dashboard/pos");
    await page.getByLabel("Uang awal").fill("99000");
    await picker.selectOption(drawer.id);
    const movements = page.getByRole("region", { name: "Mutasi antarsif" });
    await expect(movements).toContainText(/Penyesuaian kas.*\+Rp\s?1\.000/);
    await expect(movements).toContainText(/Uang awal seharusnya\s*Rp\s?99\.000/);
    await expect(movements).not.toContainText("pribadi");
    await expect(page.getByLabel("Alasan selisih awal")).toHaveCount(0);

    await page.goto("/dashboard/reports/balance-sheet?currencyCode=IDR");
    await expect(page.getByText("Pengurangan saldo dari hitung kas", { exact: true })).toBeVisible();
    await expect(page.locator("dl").filter({ hasText: "Arus kas bersih" })).toContainText(/Arus kas bersih\s*-Rp\s?1\.000/);
    await button("Tutup buku").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Bulan laporan (WIB)").fill(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 7));
    await expect(dialog).toContainText(/Pengurangan saldo dari hitung kas\s*Rp\s?1\.000/);
    await expect(dialog).not.toContainText("Penambahan saldo dari hitung kas");
  });

test("cash invoice payments between shifts update the drawer once and stay private",
  async ({ page, baseURL }) => {
    const { api, button, picker, drawer } = await fixture(page, baseURL!, 100000, 100000);
    const date = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    const customer = await api("customers", { name: "Pelanggan pribadi" });
    const invoice = await api("invoices", { customerId: customer.id, issueDate: date, dueDate: date,
      items: [{ description: "Pesanan pribadi", qty: 1, unitPrice: 30000 }] });
    const path = "invoices/" + invoice.id;
    await api(path + "/status", { status: "sent" }, "PATCH");
    await api(path + "/payments", { date, amount: 30000, method: "cash", idempotencyKey: randomUUID(),
      cashAccountId: drawer.id, note: "Catatan pribadi" });
    await page.goto("/dashboard/pos");
    await page.getByLabel("Uang awal").fill("130000");
    await picker.selectOption(drawer.id);
    const details = page.getByRole("region", { name: "Mutasi antarsif" });
    await expect(details).toContainText(/Pembayaran faktur.*\+Rp\s?30\.000/);
    await expect(details).not.toContainText("pribadi");
    await expect(details).toContainText(/Uang awal seharusnya\s*Rp\s?130\.000/);
    await expect(page.getByLabel("Alasan selisih awal")).toHaveCount(0);
    await page.getByRole("checkbox", { name: /Saya sudah memeriksa mutasi/ }).check();
    await button("Buka sif").click();
    await expect(button("Tutup sif")).toBeVisible();
    expect(await api("pos/sessions/active")).toMatchObject({ expectedCash: 130000, openingDifference: 0, cashIn: 0 });
    const book = await api("reports/opening-balances?currencyCode=IDR");
    const account = book.accounts.find((row: { id: string }) => row.id === drawer.id);
    expect(account.book.balance).toBe(130000);
    expect(account.book.entries).toHaveLength(1);
  });

test("money sent by another drawer explains the next opening and stays in shift history",
  async ({ page, baseURL }) => {
    const { api, button, picker, drawer, spare } = await fixture(page, baseURL!, 100000, 100000);
    const sender = await api("pos/sessions/open", { drawerAccountId: spare.id, openingCash: 100000 });
    await api("pos/sessions/" + sender.id + "/drawer", {
      requestId: randomUUID(), expectedVersion: sender.shiftVersion, kind: "out", amount: 50000,
      counterAccountId: drawer.id, reason: "Catatan pribadi kasir pengirim",
    });
    await api("pos/sessions/" + sender.id + "/close", { closingCash: 50000 });
    await page.goto("/dashboard/pos");
    await page.getByLabel("Uang awal").fill("150000");
    await picker.selectOption(drawer.id);
    const details = page.getByRole("region", { name: "Mutasi antarsif" });
    await expect(details).toContainText(/Dari laci lain.*50\.000/);
    await expect(details).not.toContainText("Catatan pribadi");
    await expect(details).toContainText(/Uang awal seharusnya\s*Rp\s?150\.000/);
    await expect(page.getByLabel("Alasan selisih awal")).toHaveCount(0);
    await page.getByRole("checkbox", { name: /Saya sudah memeriksa mutasi/ }).check();
    await button("Buka sif").click();
    await expect(button("Tutup sif")).toBeVisible();
    expect(await api("pos/sessions/active")).toMatchObject({ expectedCash: 150000, openingDifference: 0 });
    await button("Tutup sif").click();
    await page.getByLabel("Uang akhir").fill("150000");
    await button("Konfirmasi tutup sif").click();
    await expect(button("Buka sif")).toBeVisible();
    await button("Riwayat").click();
    await expect(page.getByRole("dialog")).toContainText(/Dari laci lain.*50\.000/);
  });

test("a confirmed deposit between shifts explains the new count without creating a second movement",
  async ({ page, baseURL }) => {
    const { api, button, open, confirm, drawer } = await depositBetweenShifts(page, baseURL!);
    await expect(open).toBeDisabled();
    await expect(page.getByLabel("Alasan selisih awal")).toHaveCount(0);
    await confirm.check();
    await open.click();
    await expect(button("Tutup sif")).toBeVisible();
    const shift = await api("pos/sessions/active");
    expect(shift).toMatchObject({ previousCash: 500000, expectedOpeningCash: 100000, openingDifference: 0,
      expectedCash: 100000, openingReason: null, cashOut: 0 });
    expect(shift.handoverEntries).toHaveLength(1);
    await button("Tutup sif").click();
    await page.getByLabel("Uang akhir").fill("100000");
    await button("Konfirmasi tutup sif").click();
    await expect(open).toBeVisible();
    const [closed] = await api("pos/sessions");
    expect(closed).toMatchObject({ id: shift.id, needsReview: false, difference: 0 });
    const book = await api("reports/opening-balances?currencyCode=IDR");
    const account = book.accounts.find((row: { id: string }) => row.id === drawer.id);
    expect(account.book.balance).toBe(100000);
    expect(account.book.entries).toHaveLength(1);
    await button("Riwayat").click();
    const history = page.getByRole("dialog");
    await expect(history).toContainText(/Transfer keluar.*400\.000/);
    await expect(history).toContainText(/Uang awal seharusnya\s*Rp\s?100\.000/);
    expect(await history.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

test("only the unexplained cash difference needs a reason and a new expense invalidates the handover",
  async ({ page, baseURL }) => {
    const { api, button, open, confirm, cash, drawer, details, date } = await depositBetweenShifts(page, baseURL!);
    await cash.fill("90000");
    await expect(page.getByText(/-Rp\s?10\.000/)).toBeVisible();
    await confirm.check();
    const reason = page.getByLabel("Alasan selisih awal");
    await expect(open).toBeDisabled();
    await reason.fill("Perlu hitung ulang");
    await api("expenses", { idempotencyKey: randomUUID(), description: "Biaya kurir", categoryType: "operational",
      cashAccountId: drawer.id, date, amount: 7500, currencyCode: "IDR" });
    const stale = page.waitForResponse(res => res.url().endsWith("/pos/sessions/open") && res.status() === 409);
    await open.click();
    await stale;
    await expect(details).toContainText(/Uang awal seharusnya\s*Rp\s?92\.500/);
    await expect(details).toContainText(/Pengeluaran.*7\.500/);
    await expect(details).not.toContainText("Biaya kurir");
    await expect(details).not.toContainText("Bank pemilik");
    await expect(reason).toHaveValue("");
    await expect(confirm).not.toBeChecked();
    await reason.fill("Selisih setelah biaya");
    await expect(open).toBeDisabled();
    await confirm.check();
    await open.click();
    await expect(button("Tutup sif")).toBeVisible();
    expect(await api("pos/sessions/active")).toMatchObject({ previousCash: 500000, openingDifference: -2500,
      openingReason: "Selisih setelah biaya", expectedOpeningCash: 92500, expectedCash: 90000 });
  });

test("handover compares counted cash, records both differences and recovers a lost owner review without postings",
  async ({ page, baseURL }) => {
    const { api, button, picker, prior, drawer } = await fixture(page, baseURL!);
    await page.goto("/dashboard/pos");
    await page.getByLabel("Uang awal").fill("98000");
    await picker.selectOption(drawer.id);
    await expect(page.getByText(/Uang akhir sif sebelumnya/)).toBeVisible();
    const open = button("Buka sif");
    await expect(open).toBeEnabled();
    const openingReason = page.getByLabel("Alasan selisih awal");
    await expect(openingReason).toHaveCount(0);
    await page.getByLabel("Uang awal").fill("95000");
    await expect(open).toBeDisabled();
    await openingReason.fill("   ");
    await expect(open).toBeDisabled();
    await openingReason.fill("Hitung ulang uang kecil");
    await open.click();
    await expect(button("Tutup sif")).toBeVisible();
    const current = await api("pos/sessions/active");
    expect(current).toMatchObject({
      previousSessionId: prior.id, previousCash: 98000, openingDifference: -3000, openingReason: "Hitung ulang uang kecil",
    });
    await button("Tutup sif").click();
    await page.getByLabel("Uang akhir").fill("96000");
    await expect(button("Konfirmasi tutup sif")).toBeDisabled();
    await page.getByLabel("Alasan selisih akhir").fill("Koin ditemukan");
    await button("Konfirmasi tutup sif").click();
    await expect(open).toBeVisible();
    let posts = 0;
    await page.route("**/pos/sessions/" + current.id + "/review", async route => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      await route.abort("failed");
    });
    await button("Riwayat").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Hitung ulang uang kecil");
    await expect(dialog).toContainText("Koin ditemukan");
    const resolve = button("Selesaikan selisih");
    await expect(resolve).toBeDisabled();
    await dialog.getByLabel("Catatan penyelesaian").fill("Sudah diperiksa bersama kasir");
    await resolve.click();
    await expect(dialog).toContainText("Sudah diperiksa bersama kasir");
    await expect(resolve).toHaveCount(0);
    expect(posts).toBe(1);
    const sessions = await api("pos/sessions");
    expect(sessions[0]).toMatchObject({
      id: current.id, closingCash: 96000, difference: 1000, closingReason: "Koin ditemukan",
      needsReview: false, review: { reason: "Sudah diperiksa bersama kasir" },
    });
    expect((await api("reports/opening-balances?currencyCode=IDR")).cash).toBe(200000);
    expect(await api("pos/sessions/" + current.id + "/drawer")).toEqual([]);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

test("failed handover lookup blocks linked opening and switching drawers discards the old reason",
  async ({ page, baseURL }) => {
    const { api, button, picker, drawer, spare } = await fixture(page, baseURL!);
    await page.goto("/dashboard/pos");
    const open = button("Buka sif");
    await page.getByLabel("Uang awal").fill("95000");
    const route = "**/pos/sessions/handover?drawerAccountId=*";
    await page.route(route, handler => handler.abort("failed"));
    await picker.selectOption(drawer.id);
    await expect(page.getByRole("alert").filter({ hasText: "Serah terima gagal dimuat" })).toBeVisible();
    await page.unroute(route);
    await expect(open).toBeDisabled();
    await button("Periksa lagi").click();
    const reason = page.getByLabel("Alasan selisih awal");
    await reason.fill("Alasan laci depan");
    await picker.selectOption(spare.id);
    await expect(reason).toHaveCount(0);
    await expect(open).toBeEnabled();
    await open.click();
    await expect(button("Tutup sif")).toBeVisible();
    expect(await api("pos/sessions/active")).toMatchObject({ drawerAccountId: spare.id, previousSessionId: null, openingReason: null });
  });

test("a newer drawer count invalidates the first handover and its reason", async ({ page, baseURL }) => {
  const { api, button, picker, prior, drawer } = await fixture(page, baseURL!);
  await page.goto("/dashboard/pos");
  await page.getByLabel("Uang awal").fill("95000");
  await picker.selectOption(drawer.id);
  const reason = page.getByLabel("Alasan selisih awal");
  await reason.fill("Alasan untuk sif lama");
  const next = await api("pos/sessions/open", { openingCash: 98000, drawerAccountId: drawer.id, previousSessionId: prior.id });
  await api("pos/sessions/" + next.id + "/close", {
    closingCash: 97000, closingReason: "Uang rusak", expectedVersion: next.shiftVersion, expectedTotalTx: 0,
  });
  const open = button("Buka sif");
  const rejected = page.waitForResponse(res => res.url().endsWith("/pos/sessions/open") && res.status() === 409);
  await open.click();
  await rejected;
  await expect(page.getByText(/97\.000/)).toBeVisible();
  await expect(reason).toHaveValue("");
  await expect(open).toBeDisabled();
  await reason.fill("Alasan baru");
  await open.click();
  await expect(button("Tutup sif")).toBeVisible();
  expect(await api("pos/sessions/active")).toMatchObject({ previousSessionId: next.id, openingDifference: -2000, openingReason: "Alasan baru" });
});

test("a supervisor can explain a cash difference but cannot resolve it or see the owner's note",
  async ({ page, browser, baseURL }) => {
    const { api, spare } = await fixture(page, baseURL!);
    const email = randomUUID() + "@example.test";
    const invite = await api("team/invite", { email, role: "supervisor" });
    const token = new URLSearchParams(invite.invitePath.split("#")[1]).get("token");
    const supervisor = await browser.newPage({ baseURL, viewport: { width: 360, height: 740 } });
    try {
      await supervisor.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
      const member = await supervisor.request.post("/api/v1/auth/accept-invite", { data: { email, token, password: "Tes-Kasir-26" } });
      expect(member.ok()).toBe(true);
      const headers = { Authorization: "Bearer " + (await member.json()).data.accessToken };
      const button = (name: string) => supervisor.getByRole("button", { name, exact: true });
      await supervisor.goto("/dashboard/pos");
      await supervisor.getByLabel("Uang awal").fill("12000");
      const picker = supervisor.getByLabel("Akun kas laci");
      await expect(picker).toContainText("Laci meja belakang");
      const active = await api("pos/sessions/open", { openingCash: 12000, drawerAccountId: spare.id });
      await picker.selectOption(spare.id);
      await expect(supervisor.getByRole("alert").filter({ hasText: "Laci masih dipakai" })).toBeVisible();
      await expect(button("Buka sif")).toBeDisabled();
      await api("pos/sessions/" + active.id + "/close", {
        closingCash: 12000, expectedVersion: active.shiftVersion, expectedTotalTx: 0,
      });
      await button("Periksa lagi").click();
      await expect(supervisor.getByText("Uang akhir sif sebelumnya")).toBeVisible();
      await button("Buka sif").click();
      await button("Tutup sif").click();
      await supervisor.getByLabel("Uang akhir").fill("11500");
      await supervisor.getByLabel("Alasan selisih akhir").fill("Kurang satu koin");
      await button("Konfirmasi tutup sif").click();
      await expect(button("Buka sif")).toBeVisible();
      await button("Riwayat").click();
      await expect(supervisor.getByRole("dialog")).toContainText("Kurang satu koin");
      await expect(button("Selesaikan selisih")).toHaveCount(0);
      const [shift] = await api("pos/sessions");
      expect(shift).toMatchObject({ previousSessionId: active.id, openingDifference: 0, needsReview: true, difference: -500 });
      const path = "pos/sessions/" + shift.id + "/review";
      const data = { requestId: randomUUID(), reason: "Catatan rahasia pemilik", expectedVersion: shift.shiftVersion };
      expect((await supervisor.request.post("/api/v1/" + path, { headers, data })).status()).toBe(403);
      expect(await api(path, data)).toMatchObject({ needsReview: false, review: { reason: data.reason } });
      const sessions = await supervisor.request.get("/api/v1/pos/sessions", { headers });
      expect(sessions.ok()).toBe(true);
      const rows = (await sessions.json()).data;
      expect(rows[0].id).toBe(shift.id);
      expect(rows[0].review ?? null).toBeNull();
      expect(JSON.stringify(rows)).not.toContain(data.reason);
    } finally {
      await supervisor.close();
    }
  });
