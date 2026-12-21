import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 740 }, timezoneId: "America/Los_Angeles" });

async function scenario(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Studio Tirta", password: "Koreksi-BillKu-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { method, data, headers });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const issue = async (name: string, total: number) => {
    const customer = await api("customers", { name });
    const inv = await api("invoices", { customerId: customer.id, issueDate: "2026-12-01", dueDate: "2026-12-31",
      items: [{ description: "Desain", qty: 1, unitPrice: total }] });
    await api("invoices/" + inv.id + "/status", { status: "sent" }, "PATCH");
    return inv as { id: string; invoiceNumber: string; publicId: string };
  };
  const a = await issue("Bu Rini", 700000), b = await issue("Pak Budi", 500000);
  const payment = await api("invoices/" + a.id + "/payments", {
    date: "2026-12-02", method: "transfer", amount: 300000, idempotencyKey: randomUUID(),
  });
  const path = "/api/v1/invoices/" + a.id + "/payments/" + payment.id + "/correction";
  await page.goto("/dashboard/payments");
  await page.locator("tbody tr").filter({ hasText: a.invoiceNumber }).getByRole("button", { name: /Aksi/i }).click();
  const correct = page.getByRole("menuitem", { name: "Koreksi pembayaran" });
  await expect(correct).toBeVisible();
  await correct.click();
  const form = page.getByRole("dialog");
  const reason = "Verifikasi bukti internal";
  await form.getByLabel(/Alasan koreksi/).fill(reason);
  return { a, b, api, payment, form, path, reason };
}

test("mobile manual payment moves once after a lost response and the original receipt remains cancelled", async ({ page, baseURL }) => {
  const { a, b, api, payment, form, path, reason } = await scenario(page, baseURL!);
  await form.getByLabel("Pindahkan ke faktur lain").check();
  await form.getByLabel(/Cari faktur tujuan/).fill(b.invoiceNumber);
  await form.getByRole("radio", { name: new RegExp(b.invoiceNumber) }).check();
  await form.getByRole("button", { name: "Tinjau koreksi" }).click();
  for (const text of ["Bu Rini", "Pak Budi", "400.000", "700.000", "500.000", "200.000"]) await expect(form).toContainText(text);
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const confirm = form.getByRole("button", { name: "Konfirmasi koreksi" });
  await expect(confirm).toBeDisabled();
  await form.getByRole("checkbox", { name: /memeriksa pelanggan/i }).check();
  let posts = 0;
  page.on("request", req => { if (req.method() === "POST" && new URL(req.url()).pathname === path) posts++; });
  await page.route("**" + path, async route => {
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  await expect(page.getByRole("button", { name: "Periksa hasil koreksi" })).toBeVisible();
  await page.goto("/dashboard");
  const review = page.locator("#transaction-review");
  await expect(review).toContainText("Koreksi pembayaran");
  await review.getByRole("link", { name: /Koreksi pembayaran/ }).click();
  await expect(page.getByText("Koreksi pembayaran tersimpan.", { exact: true })).toBeVisible();
  expect(posts).toBe(1);
  await expect(page.locator("tbody tr").filter({ hasText: "Bu Rini" })).toContainText(b.invoiceNumber);
  const source = await api("invoices/public/" + a.publicId);
  const target = await api("invoices/public/" + b.publicId);
  expect(source.remaining).toBe(700000);
  expect(source.receipts).toHaveLength(0);
  expect(target.remaining).toBe(200000);
  expect(target.receipts).toHaveLength(1);
  const old = await api("receipts/public/" + payment.receiptPublicId);
  expect(old.status).toBe("cancelled");
  expect(JSON.stringify(old)).not.toContain(reason);
  expect(JSON.stringify(old)).not.toContain("Pak Budi");
  const current = await api("receipts/public/" + target.receipts[0].publicId);
  expect(current).toMatchObject({ amount: 300000, currentRemaining: 200000, customerName: "Pak Budi" });
  expect(JSON.stringify(current)).not.toContain(reason);
  await page.reload();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Periksa hasil koreksi" })).toHaveCount(0);
  expect(posts).toBe(1);
});

test("a missing manual payment correction on one invoice waits for explicit retry", async ({ page, baseURL }) => {
  const { a, api, form, path } = await scenario(page, baseURL!);
  await form.getByLabel(/Nominal yang benar/).fill("200000");
  await form.getByRole("button", { name: "Tinjau koreksi" }).click();
  await expect(form).toContainText("500.000");
  await page.route("**" + path, route => route.abort("connectionreset"), { times: 1 });
  await form.getByRole("button", { name: "Konfirmasi koreksi" }).click();
  await page.getByRole("button", { name: "Periksa hasil koreksi" }).click();
  await expect(page.getByRole("button", { name: "Kirim ulang koreksi" })).toBeVisible();
  expect((await api("invoices/public/" + a.publicId)).remaining).toBe(400000);
  await page.getByRole("button", { name: "Kirim ulang koreksi" }).click();
  await expect(page.getByText("Koreksi pembayaran tersimpan.", { exact: true })).toBeVisible();
  expect((await api("invoices/public/" + a.publicId)).remaining).toBe(500000);
  const rows = await api("invoices/" + a.id + "/payments");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ method: "transfer", amount: 200000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
