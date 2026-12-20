import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

for (const [currency, display, minorAmount] of [["IDR", "150000", 150000], ["USD", "12,50", 1250]] as const) {
  test(`a lost ${currency} expense response survives a mobile reload and posts to the reports once`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    await page.setViewportSize({ width: 390, height: 844 });
    const account = await page.request.post("/api/v1/auth/register", { data: {
      email: randomUUID() + "@example.test", password: "BillKu-expense-test", businessName: "Toko Kurir",
    } });
    expect(account.ok()).toBe(true);
    const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
    const endpoint = "/api/v1/expenses";
    await page.goto("/dashboard/expenses");
    const picker = page.getByRole("combobox", { name: "Mata uang", exact: true });
    await expect(picker).toBeVisible();
    await picker.selectOption(currency);
    const add = page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first();
    const form = page.getByRole("dialog");
    const description = form.getByLabel(/Deskripsi/), amount = form.getByLabel("Jumlah (" + currency + ") *");
    const save = form.getByRole("button", { name: "Simpan", exact: true });
    async function fillExpense() {
      await add.click();
      await description.fill("Kurir kantor");
      await amount.fill(display);
      await form.getByLabel("Tanggal").fill("2026-06-15");
    }
    await fillExpense();
    await page.route("**" + endpoint, async route => {
      const saved = await route.fetch();
      expect(saved.ok()).toBe(true);
      await saved.dispose();
      await route.abort("connectionreset");
    }, { times: 1 });
    const failed = page.waitForEvent("requestfailed", req => req.url().endsWith(endpoint) && req.method() === "POST");
    await save.click();
    await failed;
    await page.reload();
    await expect(form).toBeVisible();
    await expect(amount).toHaveValue(display);
    await expect(description).toHaveValue("Kurir kantor");
    const checks: string[] = [];
    page.on("request", req => {
      if (req.url().includes(endpoint + "/requests/") || (req.url().endsWith(endpoint) && req.method() === "POST")) checks.push(req.method());
    });
    await form.getByRole("button", { name: "Periksa penyimpanan" }).click();
    await expect(form).toBeHidden();
    expect(checks).toEqual(["GET"]);
    await expect(picker).toHaveValue(currency);
    await expect(page.getByRole("row").filter({ hasText: "Kurir kantor" })).toHaveCount(1);
    const query = "?currencyCode=" + currency;
    async function read(path: string) {
      const response = await page.request.get("/api/v1/" + path + query, { headers });
      expect(response.ok()).toBe(true);
      return (await response.json()).data;
    }
    expect(await read("expenses/summary")).toMatchObject({ transactionCount: 1, grandTotal: minorAmount });
    expect(await read("reports/profit-loss")).toMatchObject({ totalExpenses: minorAmount });
    expect(await read("reports/cash-flow")).toMatchObject({ netCashFlow: -minorAmount });

    // After acknowledgement, the same amount and description can represent a second genuine expense.
    await fillExpense();
    await save.click();
    await expect(form).toBeHidden();
    expect(await read("expenses/summary")).toMatchObject({ transactionCount: 2, grandTotal: 2 * minorAmount });
  });
}

for (const outcome of ["saved", "missing", "deleted", "discarded"] as const) {
  test("expense recovery in a new tab checks before retrying a " + outcome + " request", async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const account = await page.request.post("/api/v1/auth/register", { data: {
      email: randomUUID() + "@example.test", password: "BillKu-expense-test", businessName: "Kurir baru",
    } });
    const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
    const endpoint = "/api/v1/expenses";
    const keys: string[] = [];
    context.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith(endpoint)) keys.push(req.postDataJSON().idempotencyKey);
    });
    await page.goto("/dashboard/expenses");
    await page.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first().click();
    const form = page.getByRole("dialog");
    await form.getByLabel(/Deskripsi/).fill("Kirim paket");
    await form.getByLabel(/Jumlah/).fill("150000");
    await page.route("**" + endpoint, async route => {
      if (outcome === "saved" || outcome === "deleted") {
        const saved = await route.fetch();
        expect(saved.ok()).toBe(true);
        if (outcome === "deleted") {
          const removed = await page.request.delete(endpoint + "/" + (await saved.json()).data.id, { headers });
          expect(removed.ok()).toBe(true);
        }
      }
      await route.abort("connectionreset");
    }, { times: 1 });
    await form.getByRole("button", { name: "Simpan", exact: true }).click();
    await expect(form.getByRole("button", { name: "Periksa penyimpanan" })).toBeEnabled();
    await page.close();
    const next = await context.newPage();
    await next.setViewportSize({ width: 360, height: 740 });
    await next.goto("/dashboard/expenses");
    const recovered = next.getByRole("dialog");
    await expect(recovered.getByLabel(/Deskripsi/)).toHaveValue("Kirim paket");
    const check = recovered.getByRole("button", { name: "Periksa penyimpanan" });
    await next.route("**/expenses/requests/*", route => route.abort("connectionreset"), { times: 1 });
    await check.click();
    await expect(check).toBeEnabled();
    await expect(recovered.getByRole("button", { name: "Kirim ulang" })).toHaveCount(0);
    await check.click();
    if (outcome === "missing") {
      const retry = recovered.getByRole("button", { name: "Kirim ulang" });
      await expect(retry).toBeEnabled();
      expect(keys).toHaveLength(1);
      await retry.click();
    }
    if (outcome === "discarded") {
      next.once("dialog", dialog => dialog.accept());
      const recheck = next.waitForRequest(req => req.method() === "GET" && req.url().endsWith("/requests/" + keys[0]));
      await recovered.getByRole("button", { name: "Buang draf" }).click();
      await recheck;
    }
    await expect(recovered).toBeHidden();
    expect(keys).toHaveLength(outcome === "missing" ? 2 : 1);
    expect(new Set(keys).size).toBe(1);
    const summary = await next.request.get(endpoint + "/summary?currencyCode=IDR", { headers });
    expect((await summary.json()).data).toMatchObject({ grandTotal: outcome === "deleted" || outcome === "discarded" ? 0 : 150000 });
    await next.reload();
    await expect(next.getByRole("button", { name: "Tambah Pengeluaran", exact: true }).first()).toBeVisible();
  });
}
