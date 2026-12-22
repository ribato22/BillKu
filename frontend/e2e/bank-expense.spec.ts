import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 690 }, timezoneId: "America/Los_Angeles" });

const date = "2025-02-01";
const screen = "/dashboard/payments/reconciliation";
const base = "/api/v1/bank-reconciliation";
async function setup(page: Page, baseURL: string, duplicate = false) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Expense-test-153", businessName: "Warung Biaya",
  } });
  expect(signup.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  const api = async (path: string, data?: object) => {
    const response = await page.request.fetch(path, { method: data ? "POST" : "GET", headers, data });
    expect(response.ok(), path + " " + response.status()).toBeTruthy();
    return (await response.json()).data;
  };
  const book = "/api/v1/reports/opening-balances";
  const expenses = "/api/v1/expenses";
  const csv = "date,reference,description,amount,currency\n" + date + ",FEE-1,Biaya admin,-6500,IDR\n" +
    date + ",IN-2,Transfer,50000,IDR";
  const { mapping } = await api(base + "/columns", { csv });
  async function upload(account: string) {
    const { id } = await api(book, { requestId: randomUUID(), kind: "bank", currencyCode: "IDR", account, date, amount: 100000 });
    const input = { account, accountId: id, csv, mapping: { ...mapping, includeOutgoing: true } };
    const { reviewVersion } = await api(base + "/preview", input);
    await api(base + "/import", { ...input, reviewVersion, requestId: randomUUID(), acceptWarnings: true });
    return id;
  }
  const accountId = await upload("Bank A");
  if (duplicate) await upload("Bank B");
  await page.goto(screen + "?accountId=" + accountId);
  const row = page.getByRole("region", { name: "FEE-1", exact: true });
  const create = row.getByRole("button", { name: "Catat pengeluaran" });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const recorded = () => api(expenses);
  const manual = (day = date, assigned = true) => api(expenses, { date: day, amount: 6500, categoryType: "operational",
    cashAccountId: assigned ? accountId : undefined, description: "Biaya manual", currencyCode: "IDR", idempotencyKey: randomUUID() });
  const balances = () => api(book + "?currencyCode=IDR");
  return { row, create, dialog, button, recorded, manual, accountId, balances };
}

test("a missing bank expense survives reload and requires verified status before explicit retry", async ({ page, baseURL }) => {
  const { create, button, recorded, row } = await setup(page, baseURL!);
  const path = "**" + base + "/*/expense";
  const posts: unknown[] = [];
  await page.route(path, route => {
    posts.push(route.request().postDataJSON());
    return posts.length === 1 ? route.abort("connectionreset") : route.continue();
  });
  await create.click();
  await button("Tinjau pengeluaran").click();
  await button("Simpan dan cocokkan").click();
  const check = page.getByRole("button", { name: "Periksa hasil", exact: true });
  const retry = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await expect(check).toBeVisible();
  await page.reload();
  await expect(check).toBeVisible();
  await expect(retry).toHaveCount(0);
  await page.route(path + "/status", route => route.abort("connectionreset"), { times: 1 });
  await check.click();
  await expect(page.getByText(/Status mutasi belum dapat diperiksa/)).toBeVisible();
  await expect(retry).toHaveCount(0);
  await check.click();
  await expect(retry).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(await recorded()).toHaveLength(0);
  await retry.click();
  await expect(row).toContainText("Pengeluaran · Biaya admin");
  expect(posts).toEqual([posts[0], posts[0]]);
  expect(await recorded()).toHaveLength(1);
});

test("a newly recorded expense prevents replay even after an earlier missing status", async ({ page, baseURL }) => {
  const { create, button, manual, recorded, balances } = await setup(page, baseURL!);
  let attempts = 0;
  await page.route("**" + base + "/*/expense", route => {
    attempts++;
    return route.abort("connectionreset");
  });
  await create.click();
  await button("Tinjau pengeluaran").click();
  await button("Simpan dan cocokkan").click();
  const check = page.getByRole("button", { name: "Periksa hasil", exact: true });
  const retry = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await check.click();
  await expect(retry).toBeVisible();
  await manual();
  await retry.click();
  await expect(page.getByText(/Mutasi atau transaksi terkait sudah berubah/)).toBeVisible();
  await expect(retry).toHaveCount(0);
  await page.getByRole("button", { name: "Tutup pemeriksaan" }).click();
  await expect(check).toHaveCount(0);
  expect(attempts).toBe(1);
  expect(await recorded()).toHaveLength(1);
  expect(await balances()).toMatchObject({ accounts: [{ book: { balance: 93500 } }] });
});

test("an unavailable browser store blocks bank actions before posting", async ({ page, baseURL }) => {
  const { create, button, recorded } = await setup(page, baseURL!);
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/expense")) writes.push(request.url());
  });
  await create.click();
  await button("Tinjau pengeluaran").click();
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("pos-bank:")) throw new DOMException("Full", "QuotaExceededError");
      save.call(this, key, value);
    };
  });
  await button("Simpan dan cocokkan").click();
  await expect(page.getByText(/Permintaan belum dikirim. Periksa tab lain/)).toBeVisible();
  expect(writes).toHaveLength(0);
  expect(await recorded()).toHaveLength(0);
});

test("a mobile owner can confirm an expense once after the server reply is lost", async ({ page, baseURL }) => {
  const { row, create, dialog, button, recorded, accountId, balances } = await setup(page, baseURL!);
  await expect(page.getByRole("region", { name: "IN-2", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Catat pengeluaran", exact: true })).toHaveCount(1);
  await create.click();
  await expect(dialog).toContainText(/Bank A.*WIB.*FEE-1/);
  await expect(dialog).toContainText(/6\.500/);
  const description = dialog.getByLabel("Deskripsi");
  await expect(description).toHaveValue("Biaya admin");
  await description.fill("  ");
  await expect(button("Tinjau pengeluaran")).toBeDisabled();
  await description.fill(" Biaya bulanan ");
  await dialog.getByLabel("Kategori").selectOption("other");
  await button("Tinjau pengeluaran").click();
  const save = button("Simpan dan cocokkan");
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await recorded()).toEqual([]);
  const path = "**" + base + "/*/expense";
  let first: unknown;
  await page.route(path, async route => {
    first = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  const check = page.getByRole("button", { name: "Periksa hasil", exact: true });
  await expect(check).toBeVisible();
  await page.goto("/dashboard");
  const center = page.getByRole("region", { name: "Perlu diperiksa", exact: true });
  await center.getByRole("button", { name: "Periksa semua" }).click();
  await expect(center).toContainText("Sudah tersimpan");
  await expect(center).not.toContainText("Biaya bulanan");
  await center.getByRole("link", { name: /Pengeluaran dari mutasi/ }).click();
  const replay = page.waitForRequest(path + "/status");
  await check.click();
  expect((await replay).postDataJSON()).toEqual(first);
  await expect(row).toContainText("Pengeluaran · Biaya bulanan");
  await expect(create).toHaveCount(0);
  expect(await recorded()).toMatchObject([{ amount: "6500", cashAccountId: accountId, description: "Biaya bulanan", categoryType: "other" }]);
  expect(await balances()).toMatchObject({ accounts: [{ id: accountId, book: { balance: 93500 } }] });
});

for (const separate of [false, true]) {
  test("cross-date expense " + (separate ? "requires explicit consent to create a separate debit" : "links a later entry without another debit"),
    async ({ page, baseURL }) => {
      const { row, create, button, dialog, manual, recorded, balances } = await setup(page, baseURL!);
      await manual("2025-02-04");
      await create.click();
      await button("Tinjau pengeluaran").click();
      const save = button("Simpan dan cocokkan");
      await expect(save).toBeDisabled();
      if (!separate) {
        await button("Pilih catatan").click();
        await expect(dialog).toContainText("Selisih 3 hari");
        await dialog.getByRole("radio", { name: /Biaya manual/ }).check();
        await button("Tautkan catatan").click();
        await expect(row).toContainText("Pengeluaran · Biaya manual");
      } else {
        await dialog.getByRole("checkbox", { name: "Ini pengeluaran berbeda" }).check();
        await save.click();
        await expect(row).toContainText("Pengeluaran · Biaya admin");
      }
      expect(await recorded()).toHaveLength(separate ? 2 : 1);
      expect(await balances()).toMatchObject({ accounts: [{ book: { balance: separate ? 87000 : 93500 } }] });
    });
}

test("cross-date expense before account opening stays visible but cannot be linked", async ({ page, baseURL }) => {
  const { create, dialog, button, manual, recorded } = await setup(page, baseURL!);
  await manual("2025-01-31", false);
  await create.click();
  await button("Tinjau pengeluaran").click();
  await expect(button("Simpan dan cocokkan")).toBeDisabled();
  await button("Pilih catatan").click();
  await expect(dialog.getByRole("radio", { name: /Biaya manual/ })).toBeDisabled();
  await expect(dialog).toContainText("mendahului saldo awal");
  await expect(button("Tautkan catatan")).toBeDisabled();
  expect(await recorded()).toHaveLength(1);
});

test("an existing debit is matched instead of creating a second expense", async ({ page, baseURL }) => {
  const { row, create, button, dialog, manual, recorded } = await setup(page, baseURL!);
  await manual();
  await create.click();
  await button("Tinjau pengeluaran").click();
  await expect(dialog).toContainText("Ada catatan");
  await expect(button("Simpan dan cocokkan")).toHaveCount(0);
  await button("Pilih catatan").click();
  await dialog.getByRole("radio", { name: /Biaya manual/ }).check();
  await button("Tautkan catatan").click();
  await expect(row).toContainText("Pengeluaran · Biaya manual");
  expect(await recorded()).toHaveLength(1);
});

test("cross-account warnings require consent and an expense created during review invalidates confirmation", async ({ page, baseURL }) => {
  const { create, button, dialog, manual, recorded } = await setup(page, baseURL!, true);
  await manual("2025-02-02");
  await create.click();
  await button("Tinjau pengeluaran").click();
  const save = button("Simpan dan cocokkan");
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /rekening lain/ }).check();
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Ini pengeluaran berbeda" }).check();
  await expect(save).toBeEnabled();
  await manual();
  await save.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await button("Muat ulang mutasi").click();
  await expect(create).toBeVisible();
  expect(await recorded()).toHaveLength(2);
});
