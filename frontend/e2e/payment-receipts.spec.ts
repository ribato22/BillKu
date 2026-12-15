import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const receiptLinks = (page: Page) => page.getByRole("link", { name: /buka kuitansi|open receipt/i });
const balanceAfter = /sisa setelah pembayaran ini|balance after this payment/i;
const currentBalance = /sisa tagihan saat ini|current invoice balance/i;
const amountReceived = /jumlah diterima|amount received/i;
const confirmed = /pembayaran tercatat|payment recorded/i;
const shareReceipt = /bagikan kuitansi|share receipt/i;
const copyReceipt = /salin tautan kuitansi|copy receipt link/i;

declare global {
  interface Window {
    recordReceiptShare: (data: ShareData) => Promise<void>;
  }
}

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

async function pay(page: Page, id: string, headers: Record<string, string>, available: string, amount: string) {
  const path = "/api/v1/invoices/" + id + "/payments";
  async function listPayments(): Promise<{ id: string; amount: number; receiptPublicId: string }[]> {
    const response = await page.request.get(path, { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  const existingIds = new Set((await listPayments()).map(payment => payment.id));
  await page.goto("/dashboard/payments/new?invoiceId=" + id);
  await expect(page.locator("#amount")).toHaveValue(available);
  await page.locator("#amount").fill(amount);
  const response = page.waitForResponse(r => r.url().endsWith("/invoices/" + id + "/payments") && r.request().method() === "POST");
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  const saved = await response;
  expect(saved.ok()).toBe(true);
  await expect(page.getByRole("heading", { name: confirmed })).toBeVisible();
  // A production navigation may discard the POST response body. Check the committed ledger entry.
  const newPayments = (await listPayments()).filter(payment => !existingIds.has(payment.id));
  expect(newPayments).toHaveLength(1);
  const [payment] = newPayments;
  expect(payment.amount).toBe(Number(amount));
  expect(payment.receiptPublicId).toMatch(/^[a-f0-9]{32}$/);
  await expect(page).toHaveURL(url => url.searchParams.get("invoiceId") === id && url.searchParams.get("paymentId") === payment.id);
  const receiptPath = "/r/" + payment.receiptPublicId;
  await expect(receiptLinks(page)).toHaveAttribute("href", receiptPath);
  await expect(page.getByRole("button", { name: /simpan pembayaran|save payment/i })).toHaveCount(0);
  return receiptPath;
}

test("a seller shares each new receipt from the mobile payment confirmation while its historical balance stays intact", async ({ page: seller, context, browser, baseURL }) => {
  await seller.setViewportSize({ width: 390, height: 844 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(baseURL!).origin });
  const shares: ShareData[] = [];
  await seller.exposeFunction("recordReceiptShare", (data: ShareData) => { shares.push(data); });
  await seller.addInitScript(() => {
    let cancelledOnce = false;
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async (data: ShareData) => {
      if (!navigator.userActivation.isActive) throw new DOMException("A tap is required", "NotAllowedError");
      await window.recordReceiptShare(data);
      if (!cancelledOnce) {
        cancelledOnce = true;
        throw new DOMException("Cancelled", "AbortError");
      }
    } });
  });
  const { invoice, headers } = await issueInvoice(seller, "IDR", 250000);
  const firstPath = await pay(seller, invoice.id, headers, "250000", "85000");
  await expect(detail(seller, amountReceived)).toHaveText(/85[.,]000/);
  await expect(detail(seller, balanceAfter)).toHaveText(/165[.,]000/);
  const confirmationUrl = seller.url();
  const share = seller.getByRole("button", { name: shareReceipt });
  await expect(share).toBeInViewport({ ratio: 1 });
  await share.click();
  await expect.poll(() => shares.length).toBe(1);
  expect(shares[0].text).toContain(invoice.invoiceNumber);
  expect(shares[0].text).toMatch(/85[.,]000/);
  expect(shares[0].text).toMatch(/165[.,]000/);
  expect(shares[0].url).toBe(new URL(firstPath, baseURL).href);
  await expect(seller).toHaveURL(confirmationUrl);
  await seller.getByRole("button", { name: copyReceipt }).click();
  expect(await seller.evaluate(() => navigator.clipboard.readText())).toBe(shares[0].url);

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
    await expect(detail(firstReceipt, amountReceived)).toHaveText(/85[.,]000/);
    await expect(detail(firstReceipt, balanceAfter)).toHaveText(/165[.,]000/);
    await expect(detail(firstReceipt, currentBalance)).toHaveText(/165[.,]000/);
    await expect(firstReceipt.getByRole("button", { name: /cetak kuitansi|print receipt/i })).toBeVisible();

    const lastPath = await pay(seller, invoice.id, headers, "165000", "165000");
    expect(lastPath).not.toBe(firstPath);
    await expect(detail(seller, amountReceived)).toHaveText(/165[.,]000/);
    await expect(detail(seller, balanceAfter)).toHaveText(/^Rp\s?0$/);
    await share.click();
    await expect.poll(() => shares.length).toBe(2);
    expect(shares[1].url).toBe(new URL(lastPath, baseURL).href);
    expect(shares[1].text).toMatch(/165[.,]000/);
    expect(shares[1].text).toMatch(/Rp\s?0\b/);
    await guest.getByRole("button", { name: /perbarui status|refresh status/i }).click();
    await expect(guest.getByText(/^(lunas|paid)$/i)).toBeVisible();
    await expect(receiptLinks(guest)).toHaveCount(2);
    const links = await receiptLinks(guest).evaluateAll(anchors => anchors.map(a => a.getAttribute("href")));
    expect(links).toContain(firstPath);
    expect(links).toContain(lastPath);
    await guest.locator(`a[href="${lastPath}"]`).click();
    await expect(detail(guest, amountReceived)).toHaveText(/165[.,]000/);
    await expect(detail(guest, balanceAfter)).toHaveText(/^Rp\s?0$/);
    await expect(detail(guest, currentBalance)).toHaveText(/^Rp\s?0$/);
    await expect(guest.locator("a").filter({ hasText: /faktur|invoice/i }).first()).toHaveAttribute("href", invoicePath);

    await firstReceipt.reload();
    await expect(detail(firstReceipt, amountReceived)).toHaveText(/85[.,]000/);
    await expect(detail(firstReceipt, balanceAfter)).toHaveText(/165[.,]000/);
    await expect(detail(firstReceipt, currentBalance)).toHaveText(/^Rp\s?0$/);

    await seller.goto(confirmationUrl);
    await expect(receiptLinks(seller)).toHaveAttribute("href", firstPath);
    await expect(detail(seller, balanceAfter)).toHaveText(/165[.,]000/);
    await share.click();
    await expect.poll(() => shares.length).toBe(3);
    expect(shares[2]).toEqual(shares[0]);
    const payments = await seller.request.get("/api/v1/invoices/" + invoice.id + "/payments", { headers });
    expect((await payments.json()).data).toHaveLength(2);
  } finally {
    await mobile.close();
  }
});

test("the original public receipt explains a cancellation and follows the corrected invoice balance", async ({ page, browser, baseURL }) => {
  const { invoice, headers } = await issueInvoice(page, "IDR", 250000);
  const payments = "/api/v1/invoices/" + invoice.id + "/payments";
  const record = (amount: number) => page.request.post(payments, { headers, data: {
    amount, date: "2026-12-04", method: "transfer", idempotencyKey: randomUUID(),
  } });
  const original = await record(250000);
  expect(original.ok()).toBe(true);
  const { id, receiptPublicId } = (await original.json()).data;
  const context = await browser.newContext({ baseURL, viewport: { width: 360, height: 640 }, serviceWorkers: "block" });
  try {
    const customer = await context.newPage();
    const receiptUrl = "/r/" + receiptPublicId;
    await customer.goto(receiptUrl);
    await expect(detail(customer, currentBalance)).toHaveText(/^Rp\s?0$/);
    const reason = "Catatan internal koreksi pembukuan";
    const cancelled = await page.request.post(payments + "/" + id + "/cancel", { headers, data: { reason } });
    expect(cancelled.ok()).toBe(true);
    await customer.getByRole("button", { name: /perbarui saldo|refresh balance/i }).click();
    await expect(customer.getByRole("heading", { name: /kuitansi dibatalkan|receipt cancelled/i })).toBeVisible();
    await expect(detail(customer, currentBalance)).toHaveText(/250[.,]000/);
    await expect(detail(customer, amountReceived)).toHaveCount(0);
    await expect(customer.getByRole("button", { name: /cetak|print/i })).toHaveCount(0);
    const publicResponse = await customer.request.get("/api/v1/receipts/public/" + receiptPublicId);
    const { data } = await publicResponse.json();
    expect(data.status).toBe("cancelled");
    expect(data.cancelledAt).toBeTruthy();
    for (const key of ["amount", "cancelledBy", "cancellationReason", "note"]) expect(data).not.toHaveProperty(key);
    expect(JSON.stringify(data)).not.toContain(reason);

    const replacement = await record(40000);
    expect(replacement.ok()).toBe(true);
    const newId = (await replacement.json()).data.receiptPublicId;
    expect(newId).not.toBe(receiptPublicId);
    await customer.reload();
    await expect(detail(customer, currentBalance)).toHaveText(/210[.,]000/);
    await customer.getByRole("link", { name: /lihat faktur|view invoice/i }).click();
    await expect(receiptLinks(customer)).toHaveCount(1);
    await expect(receiptLinks(customer)).toHaveAttribute("href", "/r/" + newId);
  } finally { await context.close(); }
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

test("a seller can retry an unavailable receipt and copy its link manually without recording another payment", async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    Object.defineProperty(navigator, "share", { value: undefined });
  });
  const { invoice, headers } = await issueInvoice(page);
  const paymentApi = "/api/v1/invoices/" + invoice.id + "/payments";
  let posts = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === paymentApi) posts++;
  });
  const publicReceipt = "**/api/v1/receipts/public/*";
  await page.route(publicReceipt, route => route.fulfill({ status: 503, json: {} }));
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  await expect(page.locator("#amount")).toHaveValue("1000000");
  await page.locator("#amount").fill("400000");
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  await expect(page.getByRole("heading", { name: confirmed })).toBeVisible();
  await expect(detail(page, amountReceived)).toHaveText(/400[.,]000/);
  await expect(page.getByRole("button", { name: /simpan pembayaran|save payment/i })).toHaveCount(0);
  await expect(receiptLinks(page)).toHaveCount(0);
  const retry = page.getByRole("button", { name: /coba lagi|try again/i });
  await expect(retry).toBeVisible();
  await page.unroute(publicReceipt);
  await retry.click();
  await expect(page.getByRole("button", { name: shareReceipt })).toHaveCount(0);
  const payments = await page.request.get(paymentApi, { headers });
  const { data } = await payments.json();
  expect(data).toHaveLength(1);
  const path = "/r/" + data[0].receiptPublicId;
  await expect(receiptLinks(page)).toHaveAttribute("href", path);
  await page.getByRole("button", { name: copyReceipt }).click();
  const manual = page.getByRole("textbox", { name: copyReceipt });
  await expect(manual).toBeFocused();
  await expect(manual).toHaveValue(new URL(path, baseURL).href);
  expect(posts).toBe(1);
});

async function losePaymentResponse(page: Page, path: string) {
  // The server commits the POST. Only its response is lost on the return trip.
  await page.route("**" + path, async route => {
    expect(route.request().method()).toBe("POST");
    const accepted = await route.fetch();
    expect(accepted.ok()).toBe(true);
    await accepted.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  const lost = page.waitForEvent("requestfailed", req => req.url().endsWith(path) && req.method() === "POST");
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  await lost;
}

test("a reload resolves an interrupted installment without another POST", async ({ page }) => {
  const { invoice, headers } = await issueInvoice(page);
  const path = "/api/v1/invoices/" + invoice.id + "/payments";
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  const amount = page.locator("#amount");
  await expect(amount).toHaveValue("1000000");
  await amount.fill("400000");
  await page.locator("#paymentDate").fill("2026-12-02");
  await losePaymentResponse(page, path);
  const original = await page.request.get(path, { headers });
  const rows = (await original.json()).data;
  expect(rows).toHaveLength(1);

  await page.reload();
  await expect(page.getByRole("heading", { name: confirmed })).toBeVisible();
  await expect(receiptLinks(page)).toHaveAttribute("href", "/r/" + rows[0].receiptPublicId);
  const after = await page.request.get(path, { headers });
  expect((await after.json()).data).toHaveLength(1);
  const publicInvoice = await page.request.get("/api/v1/invoices/public/" + invoice.publicId);
  const final = (await publicInvoice.json()).data;
  expect(final).toMatchObject({ totalPaid: 400000, remaining: 600000 });
  expect(final.receipts.map((r: { publicId: string }) => r.publicId)).toEqual([rows[0].receiptPublicId]);
});

test("a confirmation arriving during reload leaves the original attempt for the incoming page", async ({ page }) => {
  const { invoice, headers } = await issueInvoice(page);
  const path = "/api/v1/invoices/" + invoice.id + "/payments";
  const form = "/dashboard/payments/new?invoiceId=" + invoice.id;
  await page.goto(form);
  await expect(page.locator("#amount")).toHaveValue("1000000");
  await page.locator("#amount").fill("400000");
  let posts = 0;
  page.on("request", r => { if (r.url().endsWith(path) && r.method() === "POST") posts++; });
  // A browser reload has already captured the form URL but the outgoing tab can
  // still finish checking its request before the new document takes over.
  await page.route("**" + path + "/attempts/*", async route => {
    await page.evaluate(() => window.dispatchEvent(new Event("beforeunload")));
    await route.continue();
  }, { times: 1 });
  await losePaymentResponse(page, path);
  await expect(receiptLinks(page)).toBeVisible();
  const rows = (await (await page.request.get(path, { headers })).json()).data;
  expect(rows).toHaveLength(1);
  await page.goto(form);
  await expect(receiptLinks(page)).toHaveAttribute("href", "/r/" + rows[0].receiptPublicId);
  expect(posts).toBe(1);
});

test("after losing a final payment response the seller can check history when lookup fails and recover the receipt on reload", async ({ page, context }) => {
  const { invoice, headers } = await issueInvoice(page);
  const path = "/api/v1/invoices/" + invoice.id + "/payments";
  await page.goto("/dashboard/payments/new?invoiceId=" + invoice.id);
  await expect(page.locator("#amount")).toHaveValue("1000000");
  await page.route("**" + path + "/attempts/*", route => route.fulfill({ status: 503, json: {} }));
  await losePaymentResponse(page, path);
  const history = page.getByRole("link", { name: /periksa riwayat faktur|check invoice history/i });
  await expect(history).toHaveAttribute("href", "/dashboard/invoices/" + invoice.id);
  await page.reload();
  await expect(history).toBeVisible();
  await expect(page.getByRole("button", { name: /simpan pembayaran|save payment/i })).toHaveCount(0);
  const opened = context.waitForEvent("page");
  await history.click();
  const invoicePage = await opened;
  const paymentList = await page.request.get(path, { headers });
  const { data } = await paymentList.json();
  expect(data).toHaveLength(1);
  await expect(receiptLinks(invoicePage)).toHaveAttribute("href", "/r/" + data[0].receiptPublicId);
  await page.unroute("**" + path + "/attempts/*");
  await page.reload();
  await expect(page.getByRole("heading", { name: confirmed })).toBeVisible();
  await expect(receiptLinks(page)).toHaveAttribute("href", "/r/" + data[0].receiptPublicId);
});
