import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });
const endpoint = "reports/internal-transfers";
const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);

async function setup(page: Page, baseURL: string, usd = false) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: usd ? "en" : "id", url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Transfer-change-test", businessName: "Kedai Transfer",
  } });
  expect(signup.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const currencyCode = usd ? "USD" : "IDR";
  const account = async (name: string, amount: number, date = day(-2)) => (await api("reports/opening-balances", {
    requestId: randomUUID(), date, kind: "bank", account: name, amount, currencyCode,
  })).id;
  const sourceId = await account("Utama", 500000);
  const targetId = await account("Cabang", 50000);
  const date = day(-1);
  const original = { sourceId, targetId, date, amount: 120000, fee: 2500 };
  const { id } = await api(endpoint, { ...original, requestId: randomUUID() });
  const transfer = () => api(endpoint + "?currencyCode=" + currencyCode);
  const book = () => api("reports/opening-balances?currencyCode=" + currencyCode);
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  async function history() {
    await button(usd ? "Internal transfer" : "Transfer antar rekening").click();
    await button(usd ? "History" : "Riwayat").click();
  }
  async function open() {
    await page.goto("/dashboard/reports/balance-sheet");
    if (usd) await page.getByRole("combobox").selectOption("USD");
    await page.getByRole("button", { name: usd ? /Cash book/ : /Buku kas/ }).click();
    await history();
  }
  return { api, original, path: "**/api/v1/" + endpoint + "/" + id + "/correction", account, transfer, book, dialog, button, history, open };
}

test("mobile transfer correction and cancellation recover the same request after a lost response", async ({ page, baseURL }) => {
  const { original, path, account, transfer, book, dialog, button, history, open } = await setup(page, baseURL!);
  const targetId = await account("Cadangan", 100000);
  await account("Terlambat", 0, day());
  await open();
  const saveAndCheck = async (label: string, expected: object) => {
    let sent: { requestId: string } | undefined;
    await page.route(path, async route => {
      sent = route.request().postDataJSON();
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      await result.dispose();
      await route.abort("connectionreset");
    }, { times: 1 });
    await expect(button(label)).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button(label).click();
    await expect(dialog.getByRole("alert")).toContainText("belum diketahui");
    expect(sent).toEqual({ ...expected, reviewVersion: expect.any(String), requestId: expect.any(String) });
    const resumed = await page.context().newPage();
    const actions: string[] = [];
    resumed.on("request", req => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.includes("/correction/requests/") || (req.method() === "POST" && pathname.includes(endpoint))) {
        actions.push(req.method() + " " + pathname);
      }
    });
    await resumed.goto("/dashboard/reports/balance-sheet");
    await resumed.getByRole("button", { name: "Periksa transfer" }).click();
    const recovery = resumed.getByRole("dialog");
    await recovery.getByRole("button", { name: "Periksa transfer" }).click();
    await expect(recovery.getByRole("button", { name: "Transfer antar rekening" })).toBeVisible();
    expect(actions).toEqual(["GET " + path.slice(2) + "/requests/" + sent!.requestId]);
    await resumed.close();
    await page.reload();
    await page.getByRole("button", { name: /Buku kas/ }).click();
    await expect(button("Transfer antar rekening")).toBeVisible();
  };
  await button("Koreksi transfer").click();
  await expect(dialog.getByLabel("Tanggal transfer")).toHaveCount(0);
  const reason = "Salah tujuan dan biaya";
  await dialog.getByLabel("Alasan koreksi").fill(reason);
  await expect(button("Tinjau koreksi")).toBeDisabled();
  const target = dialog.getByLabel("Rekening tujuan");
  await expect(target.locator("option")).toHaveCount(3);
  await target.selectOption(targetId);
  await dialog.getByLabel("Nominal transfer").fill("150000");
  const fee = dialog.getByLabel("Biaya administrasi");
  await fee.fill("3000.20");
  await expect(button("Tinjau koreksi")).toBeDisabled();
  await fee.fill("3000");
  await button("Tinjau koreksi").click();
  const balances = dialog.locator("dl");
  await expect(balances).toContainText(/Utama.*377\.500.*347\.000/);
  await expect(balances).toContainText(/Cabang.*170\.000.*50\.000/);
  await expect(balances).toContainText(/Cadangan.*100\.000.*250\.000/);
  expect((await transfer()).history).toMatchObject([{ revision: 0, changes: [], cancelled: false }]);
  await saveAndCheck("Simpan koreksi", { action: "correct", revision: 0, reason, sourceId: original.sourceId, targetId, amount: 150000, fee: 3000 });
  expect(await book()).toMatchObject({ cash: 647000, difference: 0 });
  expect((await transfer()).history).toMatchObject([{ targetId, revision: 1, amount: 150000, fee: 3000,
    changes: [{ reason, action: "correct" }] }]);
  await history();
  await button("Batalkan transfer").click();
  await expect(dialog.getByLabel("Nominal transfer")).toHaveCount(0);
  await dialog.getByLabel("Alasan pembatalan").fill("   ");
  await expect(button("Tinjau pembatalan")).toBeDisabled();
  const cancellation = "Transfer gagal di bank";
  await dialog.getByLabel("Alasan pembatalan").fill(cancellation);
  await button("Tinjau pembatalan").click();
  await expect(balances).toContainText(/Utama.*347\.000.*500\.000/);
  await expect(balances).toContainText(/Cadangan.*250\.000.*100\.000/);
  await saveAndCheck("Ya, batalkan transfer", { action: "cancel", revision: 1, reason: cancellation });
  expect(await book()).toMatchObject({ cash: 650000, difference: 0 });
  expect((await transfer()).history).toMatchObject([{ cancelled: true, revision: 2, changes: [
    { action: "cancel", reason: cancellation, after: null }, { action: "correct", reason },
  ] }]);
  await history();
  await expect(dialog.getByText("Dibatalkan")).toBeVisible();
  await expect(button("Koreksi transfer")).toHaveCount(0);
  await expect(button("Batalkan transfer")).toHaveCount(0);
  await dialog.getByText("Riwayat perubahan (2)").click();
  await expect(dialog.getByText(reason)).toBeVisible();
  await expect(dialog.getByText(cancellation)).toBeVisible();
});

test("USD transfer correction keeps cents and refuses a stale balance", async ({ page, baseURL }) => {
  const { open, button, dialog, api, original, transfer } = await setup(page, baseURL!, true);
  await open();
  await button("Correct transfer").click();
  await expect(dialog.getByLabel("Transfer amount")).toHaveValue("1200.00");
  await dialog.getByLabel("Bank fee").fill("25.19");
  await dialog.getByLabel("Reason for correction").fill("Fee in statement");
  await button("Review correction").click();
  await expect(dialog.locator("dl")).toContainText(/3\.774,81/);
  await api("expenses", { idempotencyKey: randomUUID(), description: "Delivery", categoryType: "operational",
    cashAccountId: original.sourceId, date: original.date, amount: 80, currencyCode: "USD" });
  await button("Save correction").click();
  await expect(dialog.getByRole("alert")).toContainText("Reload");
  expect((await transfer()).history).toMatchObject([{ revision: 0, fee: 2500, changes: [] }]);
});

test("matched transfers and separately matched bank fees direct the owner to reconciliation", async ({ page, baseURL }) => {
  const { api, original, book, transfer, open, dialog, button } = await setup(page, baseURL!);
  const statement = (account: string, lines: string[]) => api("bank-reconciliation/import", {
    account, mapping: { mode: "signed", dateFormat: "iso", numberFormat: "plain", defaultCurrency: "IDR", includeOutgoing: true,
      columns: { date: "date", reference: "reference", description: "description", amount: "amount", currency: "currency" } },
    csv: ["date,reference,description,amount,currency", ...lines.map(line => original.date + "," + line + ",IDR")].join("\n"),
  });
  await statement("Utama", ["OUT,Transfer,-120000", "FEE,Biaya,-2500"]);
  await statement("Cabang", ["IN,Transfer,120000"]);
  const { outgoingId, incomingId, existingId } = (await transfer()).suggestions[0];
  await api(endpoint, { ...original, outgoingId, incomingId, existingId, requestId: randomUUID() });
  const entry = (await api("bank-reconciliation")).find((r: { reference: string }) => r.reference === "FEE");
  const source = (await book()).accounts.find((a: { id: string }) => a.id === original.sourceId);
  const fee = source.book.entries.find((item: { kind: string }) => item.kind === "expense");
  await api("bank-reconciliation/" + entry.id + "/record", { kind: "expense", id: fee.id, expectedVersion: entry.version });
  await open();
  await expect(dialog).toContainText("Lepas pasangan mutasi transfer");
  await expect(dialog).toContainText("pencocokan mutasi biaya administrasi");
  await expect(button("Koreksi transfer")).toHaveCount(0);
  await expect(button("Batalkan transfer")).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "Buka rekonsiliasi bank" })).toHaveAttribute("href", "/dashboard/payments/reconciliation");
});
