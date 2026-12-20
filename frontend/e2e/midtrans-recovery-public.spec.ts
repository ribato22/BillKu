import { expect, test, type Page } from "@playwright/test";

const id = "midtrans-recovery";
const path = "/pay/" + id;
const returned = path + "?return=1&transaction_status=settlement&status_code=200";
const endpoint = "**/api/v1" + path;
const pay = /bayar sekarang|pay now/i;
const refresh = /perbarui status|refresh status/i;
const open = /buka kuitansi|open receipt/i;
const warning = /jangan bayar lagi|do not pay again/i;
const due = /sisa tagihan|amount outstanding/i;

test.use({ viewport: { width: 360, height: 640 } });

async function simulate(page: Page, expired = false) {
  const state = { reads: 0, checks: 0, paid: false, held: false };
  await page.route(endpoint, route => {
    const { paid, held } = state;
    state.reads++;
    return route.fulfill({ json: {
      id, provider: "MIDTRANS", isSandbox: true, status: paid ? "PAID" : expired ? "EXPIRED" : "ACTIVE",
      amount: "75000", expiresAt: expired ? new Date(Date.now() - 30000).toISOString() : "2099-01-01T00:00:00Z",
      paymentUrl: paid || expired ? null : "https://payments.example.test/never-contact",
      pendingPosting: held, receiptPublicId: paid && !held ? "confirmed" : null,
      customer: { name: "Ayu" }, business: { name: "Toko" },
      invoice: { invoiceNumber: "INV-MT", issueDate: "2026-10-01", dueDate: "2026-10-31",
        currencyCode: "IDR", currencyMinorUnit: 0, subtotal: "200000", total: "200000", totalCredited: "0",
        totalPaid: paid && !held ? "200000" : "125000", remaining: paid && !held ? "0" : "75000",
        status: paid && !held ? "paid" : "partial", items: [] },
    } });
  });
  return state;
}

test("mobile Midtrans return recovers a payment after checkout expiry and a missing webhook", async ({ page }) => {
  const state = await simulate(page, true);
  await page.route(endpoint + "/check", route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeNull();
    state.checks++;
    state.paid = true;
    return route.fulfill({ json: { data: { status: "PAID" } } });
  });
  await page.goto(returned);
  await expect(page.getByRole("link", { name: open })).toHaveAttribute("href", "/r/confirmed");
  await expect(page.getByRole("button", { name: pay })).toHaveCount(0);
  await expect(page.getByText(/link expired|tautan kedaluwarsa|link kadaluarsa/i)).toHaveCount(0);
  expect(state.checks).toBe(1);
  expect(state.reads).toBeGreaterThanOrEqual(2);
  await page.getByRole("button", { name: refresh }).click();
  await expect.poll(() => state.reads).toBeGreaterThanOrEqual(3);
  expect(state.checks).toBe(1);
});

test("a lost Midtrans check never reoffers payment and a manual refresh respects the cooldown", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-01T10:00:00Z"));
  const state = await simulate(page);
  await page.route(endpoint + "/check", route => {
    state.checks++;
    if (state.checks === 1) return route.abort("connectionreset");
    state.paid = true;
    return route.fulfill({ json: { data: { status: "PAID" } } });
  });
  await page.goto(path);
  await expect(page.getByRole("button", { name: pay })).toBeVisible();
  expect(state.checks).toBe(0);
  await page.goto(returned);
  await expect(page.getByText(/midtrans belum dapat dihubungi|could not reach midtrans/i)).toBeVisible();
  await expect(page.getByText(warning)).toBeInViewport();
  await expect(page.getByRole("button", { name: pay })).toHaveCount(0);
  await expect(page.getByText(due)).toHaveCount(0);
  await expect(page.getByRole("link", { name: open })).toHaveCount(0);
  await page.getByRole("button", { name: refresh }).click();
  await expect(page.getByText(/menunggu konfirmasi pembayaran|awaiting payment confirmation/i)).toBeVisible();
  expect(state.checks).toBe(1);
  await page.clock.setFixedTime(new Date("2026-12-01T10:00:16Z"));
  await page.getByRole("button", { name: refresh }).click();
  await expect(page.getByRole("link", { name: open })).toHaveAttribute("href", "/r/confirmed");
  expect(state.checks).toBe(2);
});

test("restoring a Midtrans tab after the cooldown reads status without repeating the check", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-01T10:00:00Z"));
  const state = await simulate(page);
  await page.route(endpoint + "/check", route => {
    state.checks++;
    return route.fulfill({ json: { data: { status: "PENDING" } } });
  });
  await page.goto(returned);
  await expect(page.getByText(/menunggu konfirmasi pembayaran|awaiting payment confirmation/i)).toBeVisible();
  expect(state.checks).toBe(1);
  const before = state.reads;
  await page.clock.setFixedTime(new Date("2026-12-01T10:00:20Z"));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect.poll(() => state.reads).toBeGreaterThan(before);
  await expect(page.getByText(warning)).toBeVisible();
  await expect(page.getByRole("button", { name: pay })).toHaveCount(0);
  expect(state.checks).toBe(1);
});

test("a failed Midtrans attempt cannot be marked paid by query parameters", async ({ page }) => {
  const state = await simulate(page);
  await page.route(endpoint + "/check", route => {
    state.checks++;
    return route.fulfill({ json: { data: { status: "FAILED" } } });
  });
  await page.goto(returned);
  await expect(page.getByText(/midtrans melaporkan pembayaran gagal|midtrans reported a failed payment/i)).toBeVisible();
  await expect(page.getByRole("button", { name: pay })).toHaveCount(0);
  await expect(page.getByRole("link", { name: open })).toHaveCount(0);
  await expect(page.getByText(/pembayaran berhasil|payment success/i)).toHaveCount(0);
  expect(state.checks).toBe(1);
});

test("a recovered Midtrans payment in a closed period shows a hold until the owner posts it", async ({ page }) => {
  const state = await simulate(page);
  await page.route(endpoint + "/check", route => {
    state.checks++;
    state.paid = state.held = true;
    return route.fulfill({ json: { data: { status: "PAID", pendingPosting: true } } });
  });
  await page.goto(returned);
  await expect(page.getByText(/midtrans sudah menerima pembayaran|midtrans has received your payment/i)).toBeInViewport();
  await expect(page.getByRole("button", { name: pay })).toHaveCount(0);
  await expect(page.getByText(due)).toHaveCount(0);
  await expect(page.getByRole("link", { name: open })).toHaveCount(0);
  state.held = false;
  await page.getByRole("button", { name: refresh }).click();
  await expect(page.getByRole("link", { name: open })).toHaveAttribute("href", "/r/confirmed");
  await expect(page.getByText(warning)).toHaveCount(0);
  expect(state.checks).toBe(1);
});
