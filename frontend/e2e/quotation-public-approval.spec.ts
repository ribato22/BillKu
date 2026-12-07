import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("a customer reviews the exact published quotation and decides on a phone without signing in", async ({ page, browser, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Quotation-customer-test", businessName: "Studio Contoh",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  async function post(path: string, data: object) {
    const res = await page.request.post("/api/v1/" + path, { headers, data });
    expect(res.ok()).toBe(true);
    return (await res.json()).data;
  }
  const customer = await post("customers", { name: "Pembeli Contoh" });
  const initial = await post("quotations", { customerId: customer.id, currencyCode: "IDR", issueDate: "2026-01-01", validUntil: "2099-01-10",
    items: [{ description: "Konsultasi studio", qty: 1, unitPrice: 500000 }] });
  await page.goto("/dashboard/quotations");
  await page.getByRole("button", { name: "Tindakan untuk " + initial.quotationNumber }).click();
  await page.getByRole("menuitem", { name: "Kirim ke Pelanggan" }).click();
  await page.getByRole("button", { name: "Salin tautan pelanggan" }).click();
  const linkField = page.getByRole("textbox", { name: "Tautan penawaran pelanggan" });
  await expect(linkField).toBeVisible();
  const firstUrl = await linkField.inputValue();
  const buyer = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    await buyer.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const mobile = await buyer.newPage();
    await mobile.goto(firstUrl);
    await expect(mobile.getByRole("heading", { name: "Penawaran " + initial.quotationNumber })).toBeVisible();
    await expect(mobile.getByRole("button", { name: "Setujui penawaran" })).toBeVisible();
    const edited = await page.request.patch("/api/v1/quotations/" + initial.id, { headers, data: {
      expectedVersion: 0, items: [{ description: "Konsultasi studio", qty: 1, unitPrice: 550000 }],
    } });
    expect(edited.ok()).toBe(true);
    const second = await post("quotations/" + initial.id + "/approval-link", { expectedVersion: 1 });
    await mobile.reload();
    await expect(mobile.getByText(/Arsip versi sebelumnya/)).toBeVisible();
    await expect(mobile.getByText(/Rp\s*500\.000/).first()).toBeVisible();
    await expect(mobile.getByRole("button", { name: "Setujui penawaran" })).toHaveCount(0);
    await mobile.goto(new URL("/q/" + second.publicId, firstUrl).href);
    await mobile.getByRole("button", { name: "Setujui penawaran" }).click();
    await expect(mobile.getByText(/Setujui penawaran senilai Rp\s*550\.000/)).toBeVisible();
    await mobile.getByRole("button", { name: "Konfirmasi keputusan" }).click();
    await expect(mobile.getByText("Penawaran disetujui.", { exact: true })).toBeVisible();
    await mobile.reload();
    await expect(mobile.getByText(/Keputusan dicatat/)).toBeVisible();
    await page.goto("/dashboard/quotations");
    await expect(page.getByRole("row").filter({ hasText: initial.quotationNumber })).toContainText("Diterima");
    await page.getByRole("button", { name: "Tindakan untuk " + initial.quotationNumber }).click();
    await page.getByRole("menuitem", { name: "Lihat isi penawaran" }).click();
    await expect(page.getByRole("dialog")).toContainText("Keputusan melalui tautan pelanggan dicatat");
    const invoice = await post("quotations/" + initial.id + "/convert", {});
    expect(invoice.total).toBe(550000);
  } finally { await buyer.close(); }
});
