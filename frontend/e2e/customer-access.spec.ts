import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await context.route("**/api/v1/quotation-approvals/wake/opened", route => route.fulfill({ status: 204 }));
});

const invoice = {
  publicId: "wake", invoiceNumber: "INV-WAKE", status: "partial",
  issueDate: "2026-12-01", dueDate: "2026-12-31", currencyCode: "IDR", currencyMinorUnit: 0,
  subtotal: 50000, discountAmount: 0, taxAmount: 0, total: 50000, totalPaid: 15000,
  totalCredited: 0, remaining: 35000, items: [], receipts: [],
  business: { name: "Toko Contoh" }, customer: { name: "Pembeli" },
};
const shared = { businessName: invoice.business.name, customerName: invoice.customer.name };
const offer = {
  ...shared, quotationNumber: "QUO-WAKE", currencyCode: "IDR", currencyMinorUnit: 0,
  validUntil: "2099-01-01", total: "50000", items: [], state: "open",
};
const checkout = {
  id: "wake", invoice, business: invoice.business, customer: invoice.customer,
  status: "ACTIVE", amount: "35000", expiresAt: "2099-01-01T00:00:00Z",
  paymentUrl: "https://payments.example.test/checkout", provider: "MIDTRANS", isSandbox: true,
};

for (const doc of [
  { path: "i", api: "invoices/public", reply: { data: invoice }, label: "INV-WAKE" },
  { path: "r", api: "receipts/public", reply: { data: {
    ...shared, invoiceNumber: invoice.invoiceNumber, invoicePublicId: "wake",
    receiptNumber: "R-WAKE", date: invoice.issueDate, method: "cash", amount: 15000,
    currencyCode: "IDR", currencyMinorUnit: 0, status: "active", invoiceTotal: 50000,
    remainingAfter: 35000, currentRemaining: 35000,
  } }, label: "R-WAKE" },
  { path: "retur", api: "returns/public", reply: { data: {
    ...shared, invoiceNumber: invoice.invoiceNumber, invoicePublicId: null,
    returnNumber: "RET-WAKE", createdAt: invoice.issueDate, total: 40000,
    currencyCode: "IDR", currencyMinorUnit: 0, creditAmount: 35000, refundAmount: 5000,
    refundMethod: "transfer", remainingAfter: 0, items: [{ description: "Buku", qty: 2, amount: 40000 }],
  } }, label: "RET-WAKE" },
  { path: "s", api: "statements/public", reply: { data: { ...shared, groups: [] } }, label: shared.customerName },
  { path: "q", api: "quotation-approvals", reply: { data: offer }, label: offer.quotationNumber },
  { path: "pay", api: "pay", reply: checkout, label: invoice.invoiceNumber },
]) {
  test(`/${doc.path} recovers from a sleeping API on mobile`, async ({ page }) => {
    let awake = false;
    let failures = 0;
    await page.route(`**/api/v1/${doc.api}/wake`, route => {
      expect(route.request().method()).toBe("GET");
      if (awake) return route.fulfill({ json: doc.reply });
      failures++;
      return route.fulfill({ status: 500 });
    });
    await page.goto(`/${doc.path}/wake`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("status").filter({ hasText: /menghubungkan kembali/i })).toBeVisible();
    awake = true;
    expect(failures).toBeGreaterThan(0);
    await expect(page.getByText(doc.label).first()).toBeVisible();
    if (doc.path === "retur") {
      await expect(page.getByRole("link", { name: "Lihat faktur" })).toHaveCount(0);
      await expect(page.getByText("Transfer bank", { exact: true })).toBeVisible();
    }
    if (doc.path === "pay") {
      await expect(page.getByRole("button", { name: /bayar sekarang/i })).toBeInViewport();
    }
  });
}

test("a missing invoice stops immediately and an unavailable API allows a manual retry", async ({ page }) => {
  let status = 404;
  await page.route("**/api/v1/invoices/public/wake", route => {
    return status === 200 ? route.fulfill({ json: { data: invoice } }) : route.fulfill({ status });
  });
  await page.goto("/i/wake");
  await expect(page.getByText("Faktur tidak tersedia", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Coba Lagi/i })).toHaveCount(0);
  status = 503;
  await page.reload();
  await expect(page.getByText(/BillKu belum bisa dihubungi/i)).toBeVisible();
  status = 200;
  await page.getByRole("button", { name: /Coba Lagi/i }).click();
  await expect(page.getByText(invoice.invoiceNumber).first()).toBeVisible();
});

test("an offline receipt explains how to reconnect without reporting a missing link", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { get: () => false }));
  await page.goto("/r/offline");
  await expect(page.getByRole("heading", { name: /Anda sedang offline/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /Coba Lagi/i })).toBeVisible();
});

test("a failed preflight needs a fresh tap before leaving for checkout", async ({ page }) => {
  let requests = 0;
  let initial = true;
  await page.route("**/api/v1/pay/wake", route => {
    if (initial) return route.fulfill({ json: checkout });
    requests++;
    return requests === 1 ? route.fulfill({ status: 502 }) : route.fulfill({ json: checkout });
  });
  await page.route(checkout.paymentUrl, route => route.fulfill({ body: "Checkout simulator" }));
  await page.goto("/pay/wake");
  const pay = page.getByRole("button", { name: /bayar sekarang/i });
  await expect(pay).toBeVisible();
  initial = false;
  await pay.click();
  await expect(page.getByRole("alert").filter({ hasText: /BillKu belum bisa dihubungi/i })).toBeVisible();
  expect(requests).toBe(1);
  await pay.click();
  await expect(page).toHaveURL(checkout.paymentUrl);
  expect(requests).toBe(2);
});

test("a dropped connection during approval does not submit the customer's choice again", async ({ page }) => {
  await page.route("**/api/v1/quotation-approvals/wake", route => route.fulfill({ json: { data: offer } }));
  let posts = 0;
  await page.route("**/api/v1/quotation-approvals/wake/decision", route => {
    posts++;
    return route.abort("connectionreset");
  });
  await page.goto("/q/wake");
  await page.getByRole("button", { name: "Setujui penawaran" }).click();
  await page.getByRole("button", { name: "Konfirmasi keputusan" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible();
  expect(posts).toBe(1);
});
