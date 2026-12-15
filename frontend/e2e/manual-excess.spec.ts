import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

async function setup(page: Page, currencyCode = "IDR", unitPrice = 1000000) {
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-payment-test", businessName: "Studio Senja",
  } });
  expect(registration.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Dina" } });
  expect(customer.ok()).toBeTruthy();
  const invoice = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, currencyCode, issueDate: "2026-01-01", dueDate: "2026-01-15",
    taxEnabled: false, items: [{ description: "Jasa", qty: 1, unitPrice }],
  } });
  expect(invoice.ok()).toBeTruthy();
  const { id, invoiceNumber } = (await invoice.json()).data;
  const path = "/api/v1/invoices/" + id;
  expect((await page.request.patch(path + "/status", { headers, data: { status: "sent" } })).ok()).toBeTruthy();
  const payments = path + "/payments";
  const payloads: Record<string, unknown>[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === payments) {
      payloads.push(request.postDataJSON());
    }
  });
  await page.goto("/dashboard/payments/new?invoiceId=" + id);
  const amount = page.locator("#amount");
  const save = page.getByRole("button", { name: /simpan pembayaran|save payment/i });
  const consent = page.getByRole("checkbox", { name: /simpan kelebihan|save the excess/i });
  const summary = async () => (await (await page.request.get(payments + "/summary", { headers })).json()).data;
  return { id, invoiceNumber, amount, consent, save, payments, payloads, headers, summary };
}

test("mobile manual excess requires explicit consent and survives a lost response with one receipt and one balance", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { id, invoiceNumber, amount, consent, save, payments, payloads, headers, summary } = await setup(page);
  await expect(amount).toHaveValue("1000000");
  await amount.fill("1500000");
  await expect(consent).not.toBeChecked();
  await expect(save).toBeDisabled();
  await consent.check();
  await amount.fill("1400000");
  await expect(consent).not.toBeChecked();
  await expect(save).toBeDisabled();
  await expect(page.getByText(/Sisa tagihan Rp/)).toContainText(/1\.000\.000.*400\.000/);
  await consent.check();
  await expect(save).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.route("**" + payments, async route => {
    const first = await route.fetch();
    expect(first.ok()).toBeTruthy();
    await first.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(page.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).toMatchObject({ amount: 1400000, saveExcess: true, expectedRemaining: 1000000, idempotencyKey: expect.any(String) });
  const credited = page.locator("dt").filter({ hasText: "Ditambahkan ke saldo pelanggan" }).locator("../dd");
  await expect(credited).toContainText(/400\.000/);
  await expect(page.locator("dt").filter({ hasText: "Untuk pelunasan faktur" }).locator("../dd")).toContainText(/1\.000\.000/);
  await expect(page.getByRole("link", { name: /buka kuitansi/i })).toBeVisible();
  const rows = (await (await page.request.get(payments, { headers })).json()).data;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ amount: 1400000, excessAmount: 400000 });
  const receipt = await page.request.get("/api/v1/receipts/public/" + rows[0].receiptPublicId);
  expect((await receipt.json()).data).toMatchObject({ amount: 1400000, remainingAfter: 0, excessAmount: 400000 });
  expect(await summary()).toMatchObject({ remaining: 0, overpaid: 400000, paymentCount: 1 });
  await page.reload();
  await expect(credited).toContainText(/400\.000/);
  const manage = page.getByRole("link", { name: "Kelola saldo pelanggan" });
  await expect(manage).toHaveAttribute("href", "/dashboard/payments/customer-balances?source=" + id);
  await manage.click();
  await expect(page.getByRole("article", { name: invoiceNumber })).toContainText(/400\.000/);
});

test("manual excess recalculates cents and resets consent if another payment arrives before submission", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const { amount, consent, save, payments, payloads, headers, summary } = await setup(page, "USD", 12035);
  await expect(amount).toHaveValue("120.35");
  await amount.fill("120.361");
  await expect(save).toBeDisabled();
  await amount.fill("120.36");
  await consent.check();
  const concurrent = await page.request.post(payments, { headers, data: { amount: 250, method: "cash", date: "2026-01-02" } });
  expect(concurrent.ok()).toBeTruthy();
  const conflict = page.waitForResponse(r => r.url().endsWith(payments) && r.request().method() === "POST");
  await save.click();
  expect((await conflict).status()).toBe(409);
  await expect(page.getByText(/The outstanding amount is/)).toContainText(/117,85.*2,51/);
  await expect(amount).toHaveValue("120.36");
  await expect(consent).not.toBeChecked();
  await expect(save).toBeDisabled();
  expect(await summary()).toMatchObject({ remaining: 11785, overpaid: 0, paymentCount: 1 });
  await consent.check();
  await save.click();
  await expect(page.getByRole("heading", { name: /payment recorded/i })).toBeVisible();
  expect(payloads[0]).toMatchObject({ amount: 12036, expectedRemaining: 12035, saveExcess: true });
  expect(payloads[1]).toMatchObject({ amount: 12036, expectedRemaining: 11785, saveExcess: true });
  await expect(page.locator("dt").filter({ hasText: "Added to customer credit" }).locator("../dd")).toContainText(/2,51/);
  expect(await summary()).toMatchObject({ remaining: 0, overpaid: 251, paymentCount: 2 });
});

test("manual excess opt-in is discarded when the owner returns to a normal installment", async ({ page }) => {
  const { amount, consent, save, payloads, summary } = await setup(page);
  await expect(amount).toHaveValue("1000000");
  await amount.fill("1400000");
  await consent.check();
  await amount.fill("450000");
  await expect(consent).toHaveCount(0);
  await save.click();
  await expect(page.getByRole("heading", { name: /pembayaran tercatat|payment recorded/i })).toBeVisible();
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).not.toHaveProperty("saveExcess");
  expect(payloads[0].expectedRemaining).toBe(1000000);
  expect(await summary()).toMatchObject({ remaining: 550000, overpaid: 0, paymentCount: 1 });
});

test("a normal installment stops when a different device already recorded it", async ({ page }) => {
  const { amount, payments, save, headers, summary } = await setup(page);
  await expect(amount).toHaveValue("1000000");
  await amount.fill("400000");
  expect((await page.request.post(payments, { headers, data: { amount: 400000, date: "2026-01-02", method: "cash" } })).ok()).toBe(true);
  const conflict = page.waitForResponse(r => r.url().endsWith(payments) && r.request().method() === "POST");
  await save.click();
  expect((await conflict).status()).toBe(409);
  await expect(page.getByRole("alert").filter({ hasText: /sisa tagihan berubah|balance changed/i })).toBeVisible();
  await expect(save).toBeDisabled();
  expect(await summary()).toMatchObject({ paymentCount: 1, remaining: 600000 });
});
