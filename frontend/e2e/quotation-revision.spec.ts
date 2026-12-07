import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("staff revise an accepted quotation on mobile and invoice only the newly approved price", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-quotation-test", businessName: "Studio Revisi",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  async function post(path: string, data: object) {
    const result = await page.request.post("/api/v1" + path, { headers, data });
    expect(result.ok(), path).toBe(true);
    return (await result.json()).data;
  }
  const customer = await post("/customers", { name: "Pelanggan Studio" });
  const original = await post("/quotations", {
    customerId: customer.id, issueDate: "2026-12-07", validUntil: "2099-01-01", currencyCode: "IDR",
    items: [{ description: "Konsultasi", qty: 1, unitPrice: 500000 }],
  });
  const accept = await page.request.patch("/api/v1/quotations/" + original.id, { headers, data: { status: "accepted", expectedVersion: 0 } });
  expect(accept.ok()).toBe(true);
  await page.goto("/dashboard/quotations");
  const actions = (number: string) => page.getByRole("button", { name: "Tindakan untuk " + number, exact: true });
  await actions(original.quotationNumber).click();
  await page.getByRole("menuitem", { name: "Buat revisi" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByPlaceholder("Harga Satuan").fill("550000");
  const created = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/revisions"));
  await editor.getByRole("button", { name: "Simpan revisi" }).click();
  const revisionResponse = await created;
  expect(revisionResponse.ok()).toBe(true);
  const revisionRow = page.getByRole("row").filter({ hasText: "Revisi dari " + original.quotationNumber });
  await expect(revisionRow).toContainText(/Rp\s*550\.000/);
  const revisionActions = revisionRow.getByRole("button", { name: /Tindakan untuk/ });
  await actions(original.quotationNumber).click();
  await expect(page.getByRole("menuitem", { name: "Konversi ke Invoice" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Lihat isi penawaran" }).click();
  await expect(page.getByRole("dialog")).toContainText(/Rp\s*500\.000/);
  await page.keyboard.press("Escape");
  await revisionActions.click();
  await expect(page.getByRole("menuitem", { name: "Konversi ke Invoice" })).toHaveCount(0);
  let approvalText = "";
  page.once("dialog", async dialog => { approvalText = dialog.message(); await dialog.accept(); });
  const approved = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().includes("/quotations/"));
  await page.getByRole("menuitem", { name: "Tandai Diterima" }).click();
  expect((await approved).ok()).toBe(true);
  expect(approvalText).toMatch(/Rp\s*550\.000/);
  await revisionActions.click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("menuitem", { name: "Konversi ke Invoice" }).click();
  await expect(page).toHaveURL(/\/dashboard\/invoices\/[^/]+$/);
  const invoices = await page.request.get("/api/v1/invoices", { headers });
  expect((await invoices.json()).data).toEqual([expect.objectContaining({ currencyCode: "IDR", total: 550000 })]);
});
