import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";

async function quotationFixture(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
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
  return { initial, headers, post };
}

test("a customer reviews the exact published quotation and decides on a phone without signing in", async ({ page, browser, baseURL }) => {
  const { initial, headers, post } = await quotationFixture(page, baseURL!);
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
    await page.reload();
    await page.getByRole("button", { name: "Tindakan untuk " + initial.quotationNumber }).click();
    await page.getByRole("menuitem", { name: "Kelola tautan" }).click();
    const history = page.getByRole("dialog");
    const previous = history.getByRole("listitem", { name: "Versi 1" });
    const current = history.getByRole("listitem", { name: "Versi 2" });
    await expect(previous).toContainText("Arsip");
    await expect(previous.getByRole("button", { name: "Buat ulang tautan" })).toHaveCount(0);
    await expect(current).toContainText("Disetujui");
    await previous.getByRole("button", { name: "Cabut tautan" }).click();
    await previous.getByRole("button", { name: "Cabut akses" }).click();
    await expect(previous).toContainText("Dicabut");
    await expect(current).toContainText("Disetujui");
    await mobile.reload();
    await expect(mobile.getByText("Penawaran disetujui.", { exact: true })).toBeVisible();
  } finally { await buyer.close(); }
});

test("an owner can track, revoke and replace a customer link on mobile without reusing a stale address", async ({ page, browser, baseURL }) => {
  const { initial, headers, post } = await quotationFixture(page, baseURL!);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard/quotations");
  const actions = page.getByRole("button", { name: "Tindakan untuk " + initial.quotationNumber });
  const dialog = page.getByRole("dialog");
  const copy = dialog.getByRole("button", { name: "Salin tautan pelanggan" });
  const field = dialog.getByRole("textbox", { name: "Tautan penawaran pelanggan" });
  const manage = page.getByRole("menuitem", { name: "Kelola tautan" });
  const send = page.getByRole("menuitem", { name: "Kirim ke Pelanggan" });
  const endpoint = "quotations/" + initial.id + "/approval-links";
  await actions.click();
  await send.click();
  await copy.click();
  const firstUrl = await field.inputValue();
  const rotated = await post(endpoint + "/regenerate", { expectedVersion: 0, expectedGeneration: 1 });
  await copy.click();
  await expect(field).toHaveValue(new URL("/q/" + rotated.publicId, firstUrl).href);
  const secondUrl = await field.inputValue();
  expect(secondUrl).not.toBe(firstUrl);
  await page.keyboard.press("Escape");
  await actions.click();
  await manage.click();
  await expect(dialog).toContainText("Belum dibuka");
  const buyer = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    await buyer.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    const mobile = await buyer.newPage();
    await mobile.goto(firstUrl);
    await expect(mobile.getByText("Tautan penawaran tidak tersedia.")).toBeVisible();
    const opened = mobile.waitForResponse(response => response.url().endsWith("/" + rotated.publicId + "/opened"));
    await mobile.goto(secondUrl);
    await expect(mobile.getByRole("button", { name: "Setujui penawaran" })).toBeVisible();
    expect((await opened).ok()).toBe(true);
    const refresh = dialog.getByRole("button", { name: "Perbarui status tautan" });
    await refresh.click();
    await expect(dialog).toContainText("Sudah dibuka");
    await expect(dialog).toContainText(/Pertama dibuka.*WIB/);
    await expect(dialog).toContainText(/Terakhir dibuka.*WIB/);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await dialog.getByRole("button", { name: "Cabut tautan" }).click();
    await dialog.getByRole("button", { name: "Batal" }).click();
    await expect(dialog).toContainText("Sudah dibuka");
    await dialog.getByRole("button", { name: "Cabut tautan" }).click();
    await dialog.getByRole("button", { name: "Cabut akses" }).click();
    await expect(dialog).toContainText("Dicabut");
    await expect(copy).toHaveCount(0);
    const revoked = await mobile.request.get(new URL("/api/v1/quotation-approvals/" + rotated.publicId, secondUrl).href);
    expect(revoked.status()).toBe(404);
    await mobile.reload();
    await expect(mobile.getByText("Tautan penawaran tidak tersedia.")).toBeVisible();
    await page.keyboard.press("Escape");
    await actions.click();
    await send.click();
    await expect(dialog).toContainText("Tautan ini sudah dicabut");
    await expect(copy).toHaveCount(0);
    await dialog.getByRole("button", { name: "Kelola tautan" }).click();
    await dialog.getByRole("button", { name: "Buat ulang tautan" }).click();
    await dialog.getByRole("button", { name: "Buat tautan baru" }).click();
    await expect(dialog).toContainText("Belum dibuka");
    await expect(dialog.getByText("Pertama dibuka")).toHaveCount(0);
    await copy.click();
    const replacement = await field.inputValue();
    expect([firstUrl, secondUrl]).not.toContain(replacement);
    await mobile.goto(replacement);
    await mobile.getByRole("button", { name: "Tolak penawaran" }).click();
    await mobile.getByRole("button", { name: "Konfirmasi keputusan" }).click();
    await expect(mobile.getByText("Penawaran ditolak.", { exact: true })).toBeVisible();
    await refresh.click();
    await expect(dialog).toContainText("Ditolak");
    await expect(copy).toBeVisible();
    const history = await page.request.get("/api/v1/" + endpoint, { headers });
    expect((await history.json()).data).toMatchObject([{ decision: "rejected", decisionSource: "customer_link" }]);
  } finally { await buyer.close(); }
});
