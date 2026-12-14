import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });

const endpoint = "**/api/v1/payment-gateway/recovery";
const queue = "**/api/v1/payment-gateway/pending";
const attempt = {
  linkId: "mid-check", invoiceId: "invoice-recovery", invoiceNumber: "INV-CHECK",
  amount: 120000, currencyCode: "IDR", expiresAt: "2026-10-31T17:01:00.000Z", lastCheckedAt: null, isSandbox: true,
};
const check = endpoint + "/" + attempt.linkId + "/check";

async function owner(page: Page, baseURL: string, locale: "id" | "en") {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Midtrans-recovery-test", businessName: "Toko Pulih",
  } });
  expect(signup.ok()).toBe(true);
}

test("mobile Midtrans recovery only checks on demand, respects cooldown and refreshes the payment history", async ({ page, context, baseURL }) => {
  await owner(page, baseURL!, "id");
  await page.clock.install();
  const outcomes = ["503", "WAIT", "PENDING", "FAILED", "UNAVAILABLE", "PAID"];
  let calls = 0;
  let posted = false;
  await page.route(queue, route => route.fulfill({ json: { data: [] } }));
  await page.route(endpoint, route => route.fulfill({ json: { data: posted ? [] : [attempt] } }));
  await page.route(check, route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeFalsy();
    const status = outcomes[calls++];
    posted = status === "PAID";
    return route.fulfill(status === "503" ? { status: 503, json: {} } : { json: { data: { status, pendingPosting: false } } });
  });
  await page.route("**/api/v1/payments?includeCancelled=true", route => route.fulfill({ json: { data: posted ? [{
    id: "payment-recovery", invoiceId: attempt.invoiceId, currencyCode: "IDR", method: "qris",
    date: attempt.expiresAt, amount: attempt.amount, gatewayLinkId: attempt.linkId, receiptPublicId: "recovered",
    invoice: { invoiceNumber: attempt.invoiceNumber, currencyMinorUnit: 0, customer: { name: "Dian" } },
  }] : [] } }));
  await page.goto("/dashboard/payments");
  const panel = page.getByRole("region", { name: "Status transaksi Midtrans" });
  const action = panel.getByRole("button", { name: /Periksa status Midtrans/ });
  await expect(panel.getByRole("link", { name: attempt.invoiceNumber })).toHaveAttribute("href", "/dashboard/invoices/" + attempt.invoiceId);
  await expect(panel).toContainText(/Rp\s?120\.000/);
  await expect(panel).toContainText(/Sandbox.*1 Nov 2026.*WIB/);
  await expect(action).toBeEnabled();
  await context.setOffline(true);
  await expect(action).toBeDisabled();
  await context.setOffline(false);
  await expect(action).toBeEnabled();
  expect(calls).toBe(0);
  await action.click();
  await expect(panel.getByRole("alert")).toContainText("belum dapat diperiksa");
  for (const notice of ["Tunggu sebelum", "masih menunggu", "Percobaan pembayaran gagal", "belum dapat diperiksa"]) {
    await action.click();
    await expect(panel).toContainText(notice);
    await expect(action).toBeDisabled();
    const before = calls;
    await page.clock.fastForward(16_000);
    await expect(action).toBeEnabled();
    expect(calls).toBe(before);
  }
  await action.click();
  await expect(panel.getByRole("status")).toContainText("sudah dibukukan");
  await expect(action).toHaveCount(0);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody")).toContainText(attempt.invoiceNumber);
  await expect(page.locator("tbody a[href='/r/recovered']")).toHaveCount(1);
  expect(calls).toBe(outcomes.length);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.unrouteAll({ behavior: "wait" });
});

test("mobile Midtrans recovery sends a verified payment in a locked period to the posting queue", async ({ page, baseURL }) => {
  await owner(page, baseURL!, "en");
  let held = false;
  await page.route(endpoint, route => route.fulfill({ json: { data: held ? [] : [attempt] } }));
  await page.route(queue, route => route.fulfill({ json: { data: held ? [{
    ...attempt, customerName: "Dian", paidAt: attempt.expiresAt, verifiedAt: attempt.expiresAt,
    externalId: "MID-REF", lockedMonth: "2026-11", canRetry: false,
  }] : [] } }));
  await page.route(check, route => {
    held = true;
    return route.fulfill({ json: { data: { status: "PAID", pendingPosting: true } } });
  });
  await page.goto("/dashboard/payments");
  const panel = page.getByRole("region", { name: "Midtrans transaction status" });
  await panel.getByRole("button", { name: "Check Midtrans status" }).click();
  await expect(panel.getByRole("status")).toContainText("Do not collect again");
  const pending = page.getByRole("region", { name: "Midtrans payments" });
  await expect(pending).toContainText("1 Midtrans payment awaiting posting");
  await expect(pending).toContainText("2026-11");
  await expect(page.locator("tbody tr")).toHaveCount(0);
  await page.reload();
  await expect(pending).toContainText("1 Midtrans payment awaiting posting");
  await expect(panel).toHaveCount(0);
});

test("mobile Midtrans recovery leaves expired and cancelled checkouts out of the payment ledger", async ({ page, baseURL }) => {
  await owner(page, baseURL!, "id");
  const second = { ...attempt, linkId: "cancelled-link", invoiceNumber: "INV-SECOND", invoiceId: "second" };
  await page.route(endpoint, route => route.fulfill({ json: { data: [attempt, second] } }));
  await page.route(queue, route => route.fulfill({ json: { data: [] } }));
  await page.route(check, route => route.fulfill({ json: { data: { status: "EXPIRED" } } }));
  await page.route(endpoint + "/" + second.linkId + "/check", route => route.fulfill({ json: { data: { status: "CANCELLED" } } }));
  await page.goto("/dashboard/payments");
  const panel = page.getByRole("region", { name: "Status transaksi Midtrans" });
  const buttons = panel.getByRole("button", { name: /Periksa status Midtrans/ });
  await expect(buttons).toHaveCount(2);
  await buttons.first().click();
  await expect(panel.getByRole("status")).toContainText("Tautan pembayaran kedaluwarsa");
  await expect(buttons).toHaveCount(1);
  await buttons.click();
  await expect(panel.getByRole("status")).toContainText("Pembayaran dibatalkan");
  await expect(buttons).toHaveCount(0);
  await expect(page.locator("tbody tr")).toHaveCount(0);
});
