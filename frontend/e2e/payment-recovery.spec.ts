import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 } });

async function interruptInstallment(page: Page, baseURL: string, committed: boolean, settleElsewhere = false) {
  const context = page.context();
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await context.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-recovery-test", businessName: "Studio Sela",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await context.request.fetch("/api/v1/" + path, { headers, method, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("customers", { name: "Kedai Sore" });
  const account = await api("reports/opening-balances", {
    requestId: randomUUID(), kind: "cash", account: "Laci", currencyCode: "IDR", amount: 100000, date: "2026-01-01",
  });
  const invoice = await api("invoices", {
    customerId: customer.id, currencyCode: "IDR", taxEnabled: false, issueDate: "2026-01-02", dueDate: "2026-01-31",
    items: [{ description: "Desain kemasan", qty: 1, unitPrice: 1250000 }],
  });
  const path = "invoices/" + invoice.id + "/payments";
  await api("invoices/" + invoice.id + "/status", { status: "sent" }, "PATCH");
  const form = "/dashboard/payments/new?invoiceId=" + invoice.id;
  await page.goto(form);
  await expect(page.locator("#amount")).toHaveValue("1250000");
  await page.locator("#amount").fill("500000");
  await page.locator("#paymentDate").fill("2026-01-06");
  await page.locator("#method").click();
  await page.getByRole("option", { name: "Tunai" }).click();
  await page.getByRole("combobox", { name: "Rekening penerima" }).selectOption(account.id);
  await page.locator("#notes").fill("Termin pertama");

  const attempts: Record<string, unknown>[] = [];
  await context.route("**/api/v1/" + path, async route => {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    if (committed) {
      const result = await route.fetch();
      expect(result.status()).toBe(201);
      await result.dispose();
    }
    await route.abort("connectionreset");
  });
  // Simulate an interruption that lasts until this tab is closed.
  await page.route("**/api/v1/" + path + "/attempts/*", route => route.abort());
  const lost = page.waitForEvent("requestfailed", req => req.method() === "POST" && req.url().endsWith("/" + path));
  await page.getByRole("button", { name: "Simpan Pembayaran" }).click();
  await lost;
  await page.close();
  expect(attempts[0]).toMatchObject({
    amount: 500000, method: "cash", date: "2026-01-06", note: "Termin pertama",
    cashAccountId: account.id, idempotencyKey: expect.any(String),
  });
  const rows = await api(path);
  expect(rows).toHaveLength(committed ? 1 : 0);
  if (settleElsewhere) await api(path, { amount: 1250000, date: "2026-01-06", method: "transfer" });
  const reopened = await context.newPage();
  await reopened.goto(form);
  return { reopened, attempts, accountId: account.id, original: rows[0],
    payments: () => api(path), summary: () => api(path + "/summary") };
}

test("reopening a committed installment finds the original receipt without posting again", async ({ page, baseURL }) => {
  const { reopened, attempts, original, summary } = await interruptInstallment(page, baseURL!, true);
  await expect(reopened.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
  await expect(reopened.getByRole("link", { name: /buka kuitansi/i })).toHaveAttribute("href", "/r/" + original.receiptPublicId);
  await expect(reopened).toHaveURL(url => url.searchParams.get("paymentId") === original.id);
  expect(attempts).toHaveLength(1);
  expect(await summary()).toMatchObject({ totalPaid: 500000, remaining: 750000, paymentCount: 1 });
});

test("an unposted installment restores all fields across tabs and retries only on request", async ({ page, baseURL }) => {
  const { reopened, attempts, accountId, payments, summary } = await interruptInstallment(page, baseURL!, false);
  await expect(reopened.locator("#amount")).toHaveValue("500000");
  await expect(reopened.locator("#paymentDate")).toHaveValue("2026-01-06");
  await expect(reopened.locator("#method")).toHaveText("Tunai");
  await expect(reopened.locator("#notes")).toHaveValue("Termin pertama");
  await expect(reopened.getByRole("combobox", { name: "Rekening penerima" })).toHaveValue(accountId);
  expect(attempts).toHaveLength(1);
  expect(await payments()).toHaveLength(0);
  await reopened.getByRole("button", { name: /simpan pembayaran|coba lagi|kirim ulang|ulangi pembayaran|coba simpan/i }).click();
  await expect(reopened.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(await payments()).toHaveLength(1);
  expect(await summary()).toMatchObject({ totalPaid: 500000, remaining: 750000, paymentCount: 1 });
});

test("a missing attempt for an invoice settled elsewhere is reviewable without posting", async ({ page, baseURL }) => {
  const { reopened, payments, attempts } = await interruptInstallment(page, baseURL!, false, true);
  const settled = reopened.getByRole("alert").filter({ hasText: /sudah lunas/i });
  await expect(settled).toBeVisible();
  await expect(reopened.getByRole("button", { name: /simpan pembayaran/i })).toHaveCount(0);
  reopened.once("dialog", dialog => dialog.accept());
  await reopened.getByRole("button", { name: "Buang isian" }).click();
  await expect(settled).toHaveCount(0);
  await reopened.goto("/dashboard/payments");
  await expect(reopened.getByText(/Periksa pembayaran yang belum terkonfirmasi/i)).toHaveCount(0);
  expect(await payments()).toHaveLength(1);
  expect(attempts).toHaveLength(1);
});
