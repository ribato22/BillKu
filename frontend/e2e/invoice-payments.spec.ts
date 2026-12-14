import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function createInvoice(page: Page, { total, firstPayment }: { total: number; firstPayment: number }) {
  const registered = await page.request.post("/api/v1/auth/register", {
    data: { email: `billku-${randomUUID()}@example.test`, password: "BillKu-browser-test", businessName: "Billing Test" },
  });
  expect(registered.ok()).toBe(true);
  const { data: account } = await registered.json();
  const headers = { Authorization: `Bearer ${account.accessToken}` };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pelanggan cicilan" } });
  expect(customer.ok()).toBe(true);
  const customerId = (await customer.json()).data.id;
  const invoice = await page.request.post("/api/v1/invoices", {
    headers,
    data: { customerId, issueDate: "2026-01-01", dueDate: "2026-01-15",
      items: [{ description: "Jasa", qty: 1, unitPrice: total }] },
  });
  expect(invoice.ok()).toBe(true);
  const { data: { id, invoiceNumber, publicId } } = await invoice.json();
  if (firstPayment > 0) {
    const installment = await page.request.post(`/api/v1/invoices/${id}/payments`, {
      headers, data: { amount: firstPayment, date: "2026-01-10", method: "transfer" },
    });
    expect(installment.ok()).toBe(true);
  }
  return { id, invoiceNumber, publicId, headers, customerId };
}

const partialInvoice = { total: 1000000, firstPayment: 400000 };

test("a seller finds the 21st invoice and a guest can check credit, installments and settlement on its shared link", async ({ page, browser, baseURL }) => {
  const { id, publicId, invoiceNumber, customerId, headers } = await createInvoice(page, partialInvoice);
  for (let index = 0; index < 20; index++) {
    const newer = await page.request.post("/api/v1/invoices", { headers, data: {
      customerId, issueDate: "2026-01-01", dueDate: "2026-01-15", items: [{ description: "Arsip", qty: 1, unitPrice: 100 }],
    } });
    expect(newer.ok()).toBeTruthy();
  }
  const credit = await page.request.post("/api/v1/credit-notes", { headers, data: {
    customerId, invoiceId: id, issueDate: "2026-01-12", reason: "Retur", items: [{ description: "Retur", qty: 1, unitPrice: 100000 }],
  } });
  expect(credit.ok()).toBeTruthy();
  const credited = await page.request.post(`/api/v1/credit-notes/${(await credit.json()).data.id}/apply/${id}`, { headers });
  expect(credited.ok()).toBeTruthy();
  await page.goto("/dashboard/invoices");
  await page.getByRole("searchbox", { name: /faktur|invoice|pelanggan|customer/i }).fill(invoiceNumber);
  await page.getByRole("row").filter({ hasText: invoiceNumber }).getByRole("button").click();
  await page.getByRole("menuitem", { name: /lihat|view/i }).click();
  const share = page.getByRole("link", { name: /buka faktur pelanggan|open customer invoice/i });
  await expect(share).toHaveAttribute("href", "/i/" + publicId);

  const customer = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const guest = await customer.newPage();
    const url = (await share.getAttribute("href"))!;
    const response = await guest.goto(url);
    expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
    await expect(guest.getByRole("heading", { name: invoiceNumber })).toBeVisible();
    await expect(guest.getByText("Pelanggan cicilan")).toBeVisible();
    const totals = guest.getByLabel(/ringkasan tagihan|invoice summary/i);
    await expect(totals.getByText(/400[.,]000/)).toBeVisible();
    await expect(totals.getByText(/100[.,]000/)).toBeVisible();
    await expect(totals.getByText(/500[.,]000/)).toBeVisible();
    await expect(guest.getByRole("link", { name: /lanjut ke pembayaran|continue to payment/i })).toHaveCount(0);
    const paid = await page.request.post(`/api/v1/invoices/${id}/payments`, { headers,
      data: { amount: 500000, date: "2026-01-13", method: "transfer" },
    });
    expect(paid.ok()).toBeTruthy();
    await guest.getByRole("button", { name: /perbarui status|refresh status/i }).click();
    await expect(guest.getByText(/^(lunas|paid)$/i)).toBeVisible();
    await expect(totals.getByText(/900[.,]000/)).toBeVisible();
    await expect(totals.getByText(/^Rp\s?0$/i)).toBeVisible();
    await expect(guest).toHaveURL(new RegExp("/i/" + publicId + "$"));
    const privateInvoice = await guest.request.get(`/api/v1/invoices/${id}`);
    expect(privateInvoice.status()).toBe(401);
    await guest.goto("/i/absent-" + randomUUID());
    await expect(guest.getByRole("heading", { name: /faktur tidak tersedia|invoice unavailable/i })).toBeVisible();
  } finally {
    await customer.close();
  }
});

test("a guest returns from checkout and sees settlement only when the verified server state changes", async ({ page }) => {
  const id = randomUUID();
  const receiptId = randomUUID();
  let paid = false;
  const checkout = "https://payments.example.test/checkout";
  await page.route(checkout, route => route.fulfill({ contentType: "text/html", body: "<p>Checkout simulator</p>" }));
  await page.route(`**/api/v1/pay/${id}/check`, route => route.fulfill({ json: { data: { status: "PENDING" } } }));
  await page.route(`**/api/v1/pay/${id}`, route => route.fulfill({ json: {
    id, status: paid ? "PAID" : "ACTIVE", paymentUrl: paid ? null : checkout, amount: "500000",
    receiptPublicId: paid ? receiptId : null,
    expiresAt: "2099-01-01T00:00:00Z", paidAt: paid ? "2026-01-13" : null, provider: "MIDTRANS", isSandbox: true,
    invoice: { invoiceNumber: "INV-GUEST", issueDate: "2026-01-01", dueDate: "2026-01-15", currencyCode: "IDR", currencyMinorUnit: 0,
      subtotal: "1000000", total: "1000000", totalPaid: paid ? "900000" : "400000", totalCredited: "100000",
      remaining: paid ? "0" : "500000", status: paid ? "paid" : "partial", items: [] },
    customer: { name: "Pelanggan" }, business: { name: "Toko" },
  } }));
  await page.goto("/pay/" + id);
  await page.getByRole("button", { name: /bayar sekarang|pay now/i }).click();
  await expect(page).toHaveURL(checkout);
  await page.goto("/pay/" + id + "?return=1&transaction_status=settlement");
  await expect(page.getByText(/menunggu konfirmasi pembayaran|awaiting payment confirmation/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /bayar sekarang|pay now/i })).toHaveCount(0);
  await expect(page.getByText(/pembayaran berhasil|payment successful/i)).toHaveCount(0);
  const receipt = page.getByRole("link", { name: /buka kuitansi|open receipt/i });
  await expect(receipt).toHaveCount(0);
  paid = true;
  await page.getByRole("button", { name: /perbarui status|refresh status/i }).click();
  await expect(page.getByText(/pembayaran berhasil|payment successful/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /bayar sekarang|pay now/i })).toHaveCount(0);
  await expect(receipt).toHaveAttribute("href", "/r/" + receiptId);
});

test("an applied credit reduces the amount to collect and reversing it restores the balance", async ({ page }) => {
  const { id, headers } = await createInvoice(page, partialInvoice);
  await page.goto(`/dashboard/invoices/${id}`);
  await page.getByRole("button", { name: /buat nota kredit|create credit note/i }).click();
  await page.getByLabel(/jumlah kredit|credit amount/i).fill("100000");
  await page.getByLabel(/alasan kredit|credit reason/i).fill("Retur barang");
  await page.getByRole("button", { name: /simpan draf|save draft/i }).click();
  await page.getByRole("button", { name: /terapkan kredit|apply credit/i }).click();
  const readBalance = async () => (await (await page.request.get(`/api/v1/invoices/${id}/payments/summary`, { headers })).json()).data;
  await expect.poll(readBalance).toMatchObject({ totalPaid: 400000, totalCredited: 100000, remaining: 500000 });
  await page.goto("/dashboard/reminders");
  await expect(page.getByRole("row").filter({ hasText: "Pelanggan cicilan" })).toContainText(/500[.,]000/);
  await page.goto(`/dashboard/invoices/${id}`);
  await page.getByRole("link", { name: /catat pembayaran|record payment/i }).first().click();
  await expect(page.locator("#amount")).toHaveValue("500000");
  await page.goto(`/dashboard/invoices/${id}`);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: /batalkan kredit|reverse credit/i }).click();
  await expect.poll(readBalance).toMatchObject({ totalPaid: 400000, totalCredited: 0, remaining: 600000 });
});

test("collecting a USD installment preserves cents and leaves rupiah receivables unchanged", async ({ page }) => {
  const { headers, customerId } = await createInvoice(page, partialInvoice);
  const response = await page.request.post("/api/v1/invoices", {
    headers, data: { customerId, currencyCode: "USD", issueDate: "2026-01-01", dueDate: "2026-01-15",
      items: [{ description: "Jasa USD", qty: 1, unitPrice: 12035 }] },
  });
  expect(response.ok()).toBe(true);
  const usd = (await response.json()).data;
  await page.goto(`/dashboard/payments/new?invoiceId=${usd.id}`);
  await expect(page.locator("#amount")).toHaveValue("120.35");
  await page.locator("#amount").fill("20.05");
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  await expect(page.getByRole("heading", { name: /pembayaran tercatat|payment recorded/i })).toBeVisible();
  await expect(page.getByRole("main")).toContainText(/20[.,]05/);
  await expect(page.getByRole("main")).toContainText(/100[.,]30/);
  await page.goto("/dashboard/receivables");
  const currency = page.getByLabel(/mata uang|currency/i);
  const debtor = page.getByRole("row").filter({ hasText: "Pelanggan cicilan" });
  await expect(debtor).toContainText(/600[.,]000/);
  await currency.selectOption("USD");
  await expect(debtor).toContainText(/100[.,]30/);
  const summary = await page.request.get(`/api/v1/invoices/${usd.id}/payments/summary`, { headers });
  expect((await summary.json()).data).toMatchObject({ totalPaid: 2005, totalCredited: 0, remaining: 10030 });
});

test("the invoice owner obtains the public BillKu payment link for a customer", async ({ page }) => {
  const { id } = await createInvoice(page, partialInvoice);
  const linkId = randomUUID();
  await page.route(`**/invoices/${id}/payment-link`, async route => {
    expect(route.request().method()).toBe("POST");
    return route.fulfill({ json: { id: linkId, status: "ACTIVE" } });
  });
  await page.goto(`/dashboard/invoices/${id}`);
  await page.getByRole("button", { name: /buat tautan pembayaran|create payment link/i }).click();
  await expect(page.getByRole("link", { name: /buka tautan pelanggan|open customer link/i }))
    .toHaveAttribute("href", `/pay/${linkId}`);
});

test("recording the outstanding installment from the invoice list creates a payment", async ({ page }) => {
  const { id, invoiceNumber, headers } = await createInvoice(page, partialInvoice);
  await page.goto("/dashboard/invoices");
  await page.getByRole("row").filter({ hasText: invoiceNumber }).getByRole("button").click();
  await page.getByRole("menuitem", { name: /catat pembayaran|record payment/i }).click();
  await expect(page.locator("#amount")).toHaveValue("600000");
  await page.locator("#paymentDate").fill("2026-01-12");
  await page.locator("#method").click();
  await page.getByRole("option", { name: /tunai|cash/i }).click();
  await page.getByRole("button", { name: /simpan pembayaran|save payment/i }).click();
  await expect(page.getByRole("heading", { name: /pembayaran tercatat|payment recorded/i })).toBeVisible();
  await page.getByRole("link", { name: /lihat daftar pembayaran|view payments/i }).click();
  await expect(page).toHaveURL(/\/dashboard\/payments$/);
  const result = await page.request.get(`/api/v1/invoices/${id}/payments/summary`, { headers });
  expect((await result.json()).data).toMatchObject({ totalPaid: 1000000, remaining: 0 });
  const payments = await page.request.get(`/api/v1/invoices/${id}/payments`, { headers });
  expect((await payments.json()).data).toContainEqual(expect.objectContaining({
    amount: 600000, date: "2026-01-12T00:00:00.000Z", method: "cash",
  }));
});

test("the detail payment action opens the real balance and a fresh browser reads the debtor from the server", async ({ page }) => {
  const { id } = await createInvoice(page, partialInvoice);
  await page.goto(`/dashboard/invoices/${id}`);
  await page.getByRole("link", { name: /catat pembayaran|record payment/i }).first().click();
  await expect(page.locator("#amount")).toHaveValue("600000");
  await page.goto("/dashboard/receivables");
  const row = page.getByRole("row").filter({ hasText: "Pelanggan cicilan" });
  await expect(row).toContainText(/600[.,]000/);
  await expect(row).toContainText("1");
});

test("a fresh browser shows the saved debtor and outstanding balance in reminders", async ({ page }) => {
  const { invoiceNumber } = await createInvoice(page, partialInvoice);
  await page.goto("/dashboard/reminders");
  const invoice = page.getByRole("row").filter({ hasText: invoiceNumber });
  await expect(invoice).toContainText("Pelanggan cicilan");
  await expect(invoice).toContainText(/600[.,]000/);
});

test("a failed balance request prevents collection until the server confirms the amount", async ({ page }) => {
  const { id } = await createInvoice(page, partialInvoice);
  await page.route(`**/invoices/${id}/payments/summary`, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(`/dashboard/payments/new?invoiceId=${id}`);
  await expect(page.getByRole("alert").filter({ hasText: /sisa tagihan gagal|remaining balance/i })).toBeVisible();
  await expect(page.locator("#amount")).toBeDisabled();
  await expect(page.getByRole("button", { name: /simpan pembayaran|save payment/i })).toBeDisabled();
  await page.getByRole("button", { name: /coba lagi|try again/i }).click();
  await expect(page.locator("#amount")).toHaveValue("600000");
});

test("a signed-out customer can open a payment link that is cancelled before checkout", async ({ page }) => {
  const linkId = randomUUID();
  let active = true;
  await page.route(`**/api/v1/pay/${linkId}`, (route) => {
    return route.fulfill({ json: {
      id: linkId, status: active ? "ACTIVE" : "CANCELLED",
      paymentUrl: active ? "https://checkout.example.test/" : null,
      amount: "600000", expiresAt: "2099-01-01T00:00:00Z", provider: "MIDTRANS", isSandbox: true,
      invoice: { invoiceNumber: "INV-TEST", dueDate: "2026-01-15", subtotal: "1000000", total: "1000000", currencyCode: "IDR", items: [] },
      customer: { name: "Pelanggan cicilan" }, business: { name: "Billing Test" },
    } });
  });
  await page.goto(`/pay/${linkId}`);
  const checkout = page.getByRole("button", { name: /bayar sekarang|pay now/i });
  await expect(checkout).toBeVisible();
  active = false;
  await checkout.click();
  await expect(page.getByText(/^(link tidak aktif|link not active)$/i)).toBeVisible();
  await expect(checkout).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/pay/${linkId}$`));
});

test("a zero-total draft can be settled without entering a payment", async ({ page }) => {
  const { id, headers } = await createInvoice(page, { total: 0, firstPayment: 0 });
  await page.goto(`/dashboard/invoices/${id}`);
  const settle = page.getByRole("button", { name: /tandai lunas|mark (as )?paid/i });
  await settle.click();
  await expect(settle).toHaveCount(0);
  const invoice = await page.request.get(`/api/v1/invoices/${id}`, { headers });
  expect((await invoice.json()).data).toMatchObject({ status: "paid", payments: [] });
});
