import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

const linkId = "pending-transaction";
const invoiceNumber = "INV-PENDING";
const row = {
  linkId, invoiceId: "pending-invoice", invoiceNumber, customerName: "Dian", amount: 120000, currencyCode: "IDR",
  paidAt: "2026-10-31T17:01:00.000Z", verifiedAt: "2026-10-31T17:12:00.000Z", externalId: "MID-REF", isSandbox: true,
};

test("owner sees pending Midtrans payments, avoids repeated collection and explicitly posts after reopening", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const response = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Sandbox-BillKu-test", businessName: "Toko Siang",
  } });
  expect(response.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await response.json()).data.accessToken };
  const customer = (await (await page.request.post("/api/v1/customers", { headers, data: { name: row.customerName } })).json()).data;
  const issued = (await (await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: customer.id, issueDate: "2026-11-01", dueDate: "2026-11-30", taxEnabled: false,
    items: [{ description: "Paket", qty: 1, unitPrice: row.amount }],
  } })).json()).data;
  const path = "/api/v1/invoices/" + issued.id;
  expect((await page.request.patch(path + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
  let locked = true;
  let attempts = 0;
  const queueApi = "**/api/v1/payment-gateway/pending";
  await page.route(queueApi, route => route.fulfill({ json: { data: attempts >= 3 ? [] : [
    { ...row, invoiceNumber: issued.invoiceNumber, invoiceId: issued.id, lockedMonth: locked ? "2026-11" : null, canRetry: !locked },
  ] } }));
  await page.route(queueApi + "/" + linkId + "/retry", route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({});
    attempts++;
    return route.fulfill(attempts < 3 ? { status: attempts === 1 ? 503 : 409, json: {} } : {
      json: { data: { invoiceId: issued.id, linkId, status: "PAID", pendingPosting: false } },
    });
  });
  for (const endpoint of [path, path + "/payments/summary", "/api/v1/invoices"]) {
    const response = await page.request.get(endpoint, { headers });
    expect(response.ok()).toBe(true);
    const json = await response.json();
    if (Array.isArray(json.data)) json.data[0].pendingPosting = true;
    else json.data.pendingPosting = true;
    const glob = "**" + endpoint + (endpoint === "/api/v1/invoices" ? "?*" : "");
    await page.route(glob, route => route.fulfill({ json }));
  }
  await page.route("**/api/v1/reports/monthly-close?*", route => route.fulfill({ json: { data: {
    month: new URL(route.request().url()).searchParams.get("month"), canClose: false, canReopen: false,
    closedThrough: null, reports: [], history: [], pendingGatewayCount: 1,
  } } }));
  const summary = (await (await page.request.get("/api/v1/receivables/summary", { headers })).json()).data;
  const recent = (await (await page.request.get("/api/v1/reports/recent-invoices?limit=5", { headers })).json()).data;
  await page.route("**/api/v1/reports/recent-invoices?*", route => route.fulfill({
    json: { data: recent.map((invoice: { id: string }) => ({ ...invoice, pendingPosting: invoice.id === issued.id })) },
  }));
  await page.route(/\/api\/v1\/receivables\/summary(\?|$)/, route => route.fulfill({ json: { data: {
    ...summary, totalOutstanding: 0, totalOverdue: 0, invoiceCount: 0, overdueCount: 0, customerCount: 0, topDebtors: [],
    pendingPosting: { invoiceCount: 1, amount: row.amount },
  } } }));
  await page.route("**/api/v1/receivables/aging?*", route => route.fulfill({ json: { data: {
    ...summary, groups: ["current", "days1_6", "days7_14", "days15_30", "days31_plus"]
      .map(key => ({ key, totalAmount: 0, count: 0, invoices: [] })),
  } } }));
  await page.goto("/dashboard");
  const recentSection = page.getByRole("region", { name: "Faktur terbaru" });
  await expect(recentSection.getByText("Menunggu pembukuan", { exact: true })).toBeVisible();
  await expect(recentSection.getByRole("link", { name: /catat pembayaran/i })).toHaveCount(0);
  const panel = page.getByRole("region", { name: "Pembayaran Midtrans" });
  await expect(panel).toContainText("1 pembayaran Midtrans menunggu pembukuan");
  await panel.getByRole("link", { name: "Tinjau pembayaran" }).click();
  await expect(panel).toContainText("Buku 2026-11 WIB terkunci");
  await expect(panel).toContainText(/Rp\s?120\.000/);
  await expect(panel).toContainText(/1 Nov 2026/);
  const retry = panel.getByRole("button", { name: "Periksa dan bukukan" });
  await expect(retry).toHaveCount(0);
  await panel.getByRole("link", { name: issued.invoiceNumber }).click();
  await expect(page.getByText(/Jangan tagih atau catat ulang/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cetak", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Unduh PDF" })).toBeDisabled();
  await page.emulateMedia({ media: "print" });
  const printed = page.locator("#printable-area");
  await expect(printed).toBeVisible();
  await expect(printed).toContainText(issued.invoiceNumber);
  await expect(printed).toContainText(/Jangan tagih atau catat ulang/);
  await expect(printed).not.toContainText(/Rp\s?120\.000/);
  await page.emulateMedia({ media: "screen" });
  await expect(page.getByRole("link", { name: "Catat Pembayaran" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Buat tautan pembayaran" })).toHaveCount(0);
  await page.goto("/dashboard/invoices");
  await expect(page.getByText("Menunggu pembukuan")).toBeVisible();
  await expect(page.getByRole("link", { name: "Catat Pembayaran" })).toHaveCount(0);
  const warning = page.getByText(/1 faktur ditahan dari penagihan/);
  await expect(warning).toContainText("Collectible");
  await page.getByRole("searchbox").fill("TidakCocok");
  await expect(warning).toHaveCount(0);
  await page.getByRole("searchbox").fill("");
  await expect(warning).toBeVisible();
  // The live API has the same row count but a different pending count than the simulated list.
  let downloaded = false;
  page.on("download", () => { downloaded = true; });
  await page.getByRole("button", { name: "Unduh CSV" }).click();
  await expect(page.getByText(/Daftar faktur berubah/)).toBeVisible();
  expect(downloaded).toBe(false);
  await page.goto("/dashboard/invoices?status=overdue&currencyCode=IDR");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText(issued.invoiceNumber, { exact: true })).toHaveCount(0);
  await page.goto("/dashboard/receivables");
  const excluded = page.getByRole("complementary", { name: "Menunggu pembukuan" });
  await expect(excluded).toContainText(/Rp\s?120\.000/);
  await expect(excluded).toContainText("Penagihan dijeda");
  await expect(excluded.getByRole("link")).toHaveAttribute("href", "/dashboard/payments");
  await expect(page.getByText(issued.invoiceNumber, { exact: true })).toHaveCount(0);
  await page.goto("/dashboard/payments/new?invoiceId=" + issued.id);
  await expect(page.getByText(/Jangan tagih atau catat ulang/)).toBeVisible();
  await expect(page.locator("#amount")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Simpan Pembayaran" })).toBeDisabled();
  await page.getByRole("link", { name: "Tinjau pembayaran" }).click();
  await panel.getByRole("link", { name: "Buka Laba Rugi" }).click();
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("1 pembayaran Midtrans");
  await expect(dialog.getByRole("button", { name: /^Kunci / })).toHaveCount(0);
  locked = false;
  await dialog.getByRole("link", { name: "Tinjau pembayaran" }).click();
  await expect(retry).toBeEnabled();
  expect(attempts).toBe(0);
  await context.setOffline(true);
  await expect(retry).toBeDisabled();
  await context.setOffline(false);
  await retry.click();
  await expect(panel.getByRole("alert")).toContainText("belum dapat diperiksa di Midtrans");
  await retry.click();
  await expect(panel.getByRole("alert")).toContainText("Periksa kembali periode");
  await retry.click();
  await expect(panel.getByRole("status")).toContainText("sudah dibukukan");
  await expect(retry).toHaveCount(0);
  expect(attempts).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // The successful retry refreshes the ledger in the background.
  await page.unrouteAll({ behavior: "wait" });
});

test("a pending customer checkout and public invoice do not offer repeat payment before posting", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const publicId = "invoice-awaiting-posting";
  const invoice = {
    publicId, invoiceNumber, status: "sent", customer: { name: "Dian" }, business: { name: "Studio" },
    issueDate: "2026-10-01", dueDate: "2026-11-01", currencyCode: "IDR", currencyMinorUnit: 0,
    items: [{ description: "Paket", qty: 1, unitPrice: row.amount, total: row.amount }],
    subtotal: row.amount, total: row.amount, totalPaid: 0, totalCredited: 0, discountAmount: 0, taxAmount: 0, remaining: row.amount,
  };
  let posted = false;
  await page.route("**/api/v1/pay/" + linkId, route => route.fulfill({ json: {
    ...row, id: linkId, customer: invoice.customer, business: invoice.business, status: "PAID", provider: "MIDTRANS",
    invoice: posted ? { ...invoice, status: "paid", remaining: 0, totalPaid: row.amount } : invoice,
    pendingPosting: !posted, receiptPublicId: posted ? "confirmed-receipt" : null, paymentUrl: null,
  } }));
  await page.route("**/api/v1/invoices/public/" + publicId, route => route.fulfill({ json: { data: {
    ...invoice, pendingPosting: true, paymentLinkId: linkId,
    bankTransfer: { accountNumber: "01234567", bankName: "Bank", accountName: "Dian" },
  } } }));
  await page.goto("/pay/" + linkId + "?return=1");
  const notice = page.getByText(/Do not pay again/);
  await expect(notice).toBeInViewport();
  await expect(page.getByText("Amount outstanding")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Pay now/i })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Open receipt/i })).toHaveCount(0);
  await page.route("**/api/v1/pay/older-checkout", route => route.fulfill({ json: {
    ...row, id: "older-checkout", customer: invoice.customer, business: invoice.business, status: "EXPIRED",
    provider: "MIDTRANS", invoice: { ...invoice, pendingPosting: true }, paymentUrl: null,
  } }));
  await page.goto("/pay/older-checkout");
  await expect(notice).toBeInViewport();
  await expect(page.getByText(/Amount outstanding|request a new payment link|Payment Success/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Pay now/i })).toHaveCount(0);
  await page.route("**/api/v1/receipts/public/earlier-payment", route => route.fulfill({ json: { data: {
    publicId: "earlier-payment", receiptNumber: "KWT-123", invoiceNumber, date: "2026-10-01", method: "transfer",
    customerName: "Dian", businessName: "Studio", currencyCode: "IDR", currencyMinorUnit: 0,
    amount: 50000, invoiceTotal: 170000, remainingAfter: 120000, currentRemaining: 120000, pendingPosting: true,
  } } }));
  await page.goto("/r/earlier-payment");
  await expect(notice).toBeVisible();
  await expect(page.getByText("Current invoice balance")).toHaveCount(0);
  await page.goto("/i/" + publicId);
  await expect(notice).toBeInViewport();
  await expect(page.getByText("Amount outstanding")).toHaveCount(0);
  await expect(page.locator("#account-number")).toHaveCount(0);
  await expect(page.locator('a[href^="/pay/"]')).toHaveCount(0);
  posted = true;
  await page.goto("/pay/" + linkId);
  await expect(page.getByRole("link", { name: /Open receipt/i })).toHaveAttribute("href", "/r/confirmed-receipt");
  await expect(notice).toHaveCount(0);
});
