import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const receiptLinks = (page: Page) => page.getByRole("link", { name: /buka kuitansi|open receipt/i });
const balanceAfter = /sisa setelah pembayaran ini|balance after this payment/i;
const currentBalance = /sisa tagihan saat ini|current invoice balance/i;
const amountReceived = /jumlah diterima|amount received/i;

function detail(page: Page, name: RegExp) {
  return page.locator("dt").filter({ hasText: name }).locator("..").locator("dd");
}

async function issueInvoice(page: Page, currencyCode = "IDR", unitPrice = 1000000) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Receipt-browser-test", businessName: "Usaha Kuitansi",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pelanggan Kuitansi" } });
  expect(customer.ok()).toBe(true);
  const created = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, currencyCode, issueDate: "2026-12-01", dueDate: "2026-12-20",
    items: [{ description: "Jasa", qty: 1, unitPrice }],
  } });
  expect(created.ok()).toBe(true);
  const invoice = (await created.json()).data as { id: string; publicId: string; invoiceNumber: string };
  const issued = await page.request.patch("/api/v1/invoices/" + invoice.id + "/status", { headers, data: { status: "sent" } });
  expect(issued.ok()).toBe(true);
  return { invoice, headers };
}

async function pay(page: Page, id: string, available: string, amount: string) {
  await page.goto("/dashboard/payments/new?invoiceId=" + id);
  await expect(page.locator("#amount")).toHaveValue(available);
  await page.locator("#amount").fill(amount);
  const response = page.waitForResponse(r => r.url().endsWith("/invoices/" + id + "/payments") && r.request().method() === "POST");
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  expect((await response).ok()).toBe(true);
  await expect(page).toHaveURL(/\/dashboard\/payments$/);
}

test("an issued receipt keeps the installment's balance when the next receipt settles the customer invoice", async ({ page: seller, browser, baseURL }) => {
  const { invoice } = await issueInvoice(seller);
  await pay(seller, invoice.id, "1000000", "400000");
  await seller.goto("/dashboard/invoices/" + invoice.id);
  await expect(receiptLinks(seller)).toHaveCount(1);
  const firstPath = (await receiptLinks(seller).getAttribute("href"))!;
  expect(firstPath).toMatch(/^\/r\/[\w-]+$/);
  await expect(seller.getByRole("button", { name: /salin tautan kuitansi|copy receipt link/i })).toBeVisible();

  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    const guest = await mobile.newPage();
    const invoicePath = "/i/" + invoice.publicId;
    await guest.goto(invoicePath);
    await expect(receiptLinks(guest)).toHaveCount(1);
    await expect(receiptLinks(guest)).toHaveAttribute("href", firstPath);
    const firstReceipt = await mobile.newPage();
    const firstResponse = await firstReceipt.goto(firstPath);
    expect(firstResponse?.headers()["referrer-policy"]).toBe("no-referrer");
    await expect(firstReceipt.getByRole("heading", { name: /kuitansi pembayaran|payment receipt/i })).toBeVisible();
    await expect(firstReceipt.getByText(invoice.invoiceNumber, { exact: true }).first()).toBeVisible();
    await expect(detail(firstReceipt, amountReceived)).toHaveText(/400[.,]000/);
    await expect(detail(firstReceipt, balanceAfter)).toHaveText(/600[.,]000/);
    await expect(detail(firstReceipt, currentBalance)).toHaveText(/600[.,]000/);
    await expect(firstReceipt.getByRole("button", { name: /cetak kuitansi|print receipt/i })).toBeVisible();

    await pay(seller, invoice.id, "600000", "600000");
    await guest.getByRole("button", { name: /perbarui status|refresh status/i }).click();
    await expect(guest.getByText(/^(lunas|paid)$/i)).toBeVisible();
    await expect(receiptLinks(guest)).toHaveCount(2);
    const links = await receiptLinks(guest).evaluateAll(anchors => anchors.map(a => a.getAttribute("href")));
    expect(links).toContain(firstPath);
    const lastPath = links.find(href => href && href !== firstPath)!;
    expect(lastPath).toMatch(/^\/r\/[\w-]+$/);
    await guest.locator(`a[href="${lastPath}"]`).click();
    await expect(detail(guest, amountReceived)).toHaveText(/600[.,]000/);
    await expect(detail(guest, balanceAfter)).toHaveText(/^Rp\s?0$/);
    await expect(detail(guest, currentBalance)).toHaveText(/^Rp\s?0$/);
    await expect(guest.locator("a").filter({ hasText: /faktur|invoice/i }).first()).toHaveAttribute("href", invoicePath);

    await firstReceipt.reload();
    await expect(detail(firstReceipt, amountReceived)).toHaveText(/400[.,]000/);
    await expect(detail(firstReceipt, balanceAfter)).toHaveText(/600[.,]000/);
    await expect(detail(firstReceipt, currentBalance)).toHaveText(/^Rp\s?0$/);
  } finally {
    await mobile.close();
  }
});

test("retrying one USD payment issues a single receipt in the invoice currency", async ({ page, browser, baseURL }) => {
  const { invoice, headers } = await issueInvoice(page, "USD", 12035);
  const path = "/api/v1/invoices/" + invoice.id + "/payments";
  const data = { date: "2026-12-02", amount: 2005, method: "cash", idempotencyKey: randomUUID() };
  const first = await page.request.post(path, { headers, data });
  expect(first.ok()).toBe(true);
  const retry = await page.request.post(path, { headers, data });
  expect(retry.ok()).toBe(true);
  const payment = (await first.json()).data;
  expect((await retry.json()).data).toMatchObject({ id: payment.id, receiptPublicId: payment.receiptPublicId });
  const session = await browser.newContext({ baseURL, serviceWorkers: "block" });
  try {
    const guest = await session.newPage();
    await guest.goto("/i/" + invoice.publicId);
    await expect(receiptLinks(guest)).toHaveCount(1);
    await expect(receiptLinks(guest)).toHaveAttribute("href", "/r/" + payment.receiptPublicId);
    await guest.goto("/r/" + payment.receiptPublicId);
    await expect(detail(guest, amountReceived)).toHaveText(/(?:US\$|USD|\$)\s?20[.,]05/);
    await expect(detail(guest, balanceAfter)).toHaveText(/(?:US\$|USD|\$)\s?100[.,]30/);
    await expect(detail(guest, currentBalance)).toHaveText(/(?:US\$|USD|\$)\s?100[.,]30/);
  } finally {
    await session.close();
  }
});

test("retrying the payment form after a lost response and a page reload records one installment", async ({ page }) => {
  const { invoice, headers } = await issueInvoice(page);
  const path = "/api/v1/invoices/" + invoice.id + "/payments";
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  const amount = page.locator("#amount");
  await expect(amount).toHaveValue("1000000");
  await amount.fill("400000");
  await page.locator("#paymentDate").fill("2026-12-02");
  const save = page.getByRole("button", { name: /simpan pembayaran|save payment/i });

  // The server commits the POST. Only its response is lost on the return trip.
  await page.route("**" + path, async route => {
    expect(route.request().method()).toBe("POST");
    const accepted = await route.fetch();
    expect(accepted.ok()).toBe(true);
    await accepted.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  const lost = page.waitForEvent("requestfailed", req => req.url().endsWith(path) && req.method() === "POST");
  await save.click();
  await lost;
  const original = await page.request.get(path, { headers });
  const rows = (await original.json()).data;
  expect(rows).toHaveLength(1);

  await page.reload();
  await expect(amount).toBeEnabled();
  await amount.fill("400000");
  await page.locator("#paymentDate").fill("2026-12-02");
  await save.click();
  await expect(page).toHaveURL(/\/dashboard\/payments$/);
  const after = await page.request.get(path, { headers });
  expect((await after.json()).data).toHaveLength(1);
  const publicInvoice = await page.request.get("/api/v1/invoices/public/" + invoice.publicId);
  const final = (await publicInvoice.json()).data;
  expect(final).toMatchObject({ totalPaid: 400000, remaining: 600000 });
  expect(final.receipts.map((r: { publicId: string }) => r.publicId)).toEqual([rows[0].receiptPublicId]);
});
