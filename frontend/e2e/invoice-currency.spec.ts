import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("catalog prices follow the business currency and a foreign draft requires its own unit price", async ({ page }) => {
  const registered = await page.request.post("/api/v1/auth/register", {
    data: { email: `currency-${randomUUID()}@example.test`, password: "BillKu-browser-test", businessName: "Currency test" },
  });
  expect(registered.ok()).toBe(true);
  const { data: account } = await registered.json();
  const headers = { Authorization: `Bearer ${account.accessToken}` };
  const business = await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } });
  expect(business.ok()).toBe(true);
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Customer A" } });
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Catalog item", price: 1250 } });
  expect(customer.ok()).toBe(true);
  expect(product.ok()).toBe(true);
  const customerId = (await customer.json()).data.id;
  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Customer A" }).click();
  await page.getByRole("button", { name: /tambah item|add item/i }).click();
  await page.getByRole("row").last().getByRole("button", { name: /pilih produk|choose a product/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Catalog item.*12[.,]50/ }).click();
  await page.locator("textarea").fill("Bayar sebelum jatuh tempo");
  const createdResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/invoices"));
  await page.getByRole("button", { name: /simpan draf|save draft/i }).click();
  const created = await createdResponse;
  expect(created.ok()).toBe(true);
  const { data: newInvoice } = await created.json();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + newInvoice.id);
  const stored = await page.request.get("/api/v1/invoices", { headers });
  expect((await stored.json()).data).toEqual([expect.objectContaining({ currencyCode: "USD", currencyMinorUnit: 2, total: 1250, notes: "Bayar sebelum jatuh tempo" })]);

  // Re-adding the exact original line must not reset its stored total to zero.
  await page.goto("/dashboard/invoices/" + newInvoice.id + "/edit");
  await page.getByRole("row").last().getByRole("button").last().click();
  await page.getByRole("button", { name: /tambah item|add item/i }).click();
  await page.getByRole("row").last().getByRole("button", { name: /pilih produk|choose a product/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Catalog item/ }).click();
  await expect(page.getByRole("row").last().getByRole("cell").nth(3)).toContainText(/12[.,]50/);

  const draft = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId, currencyCode: "EUR", issueDate: "2026-01-01", dueDate: "2026-02-01",
    items: [{ description: "Original", qty: 1, unitPrice: 425 }],
  } });
  expect(draft.ok()).toBe(true);
  const id = (await draft.json()).data.id;
  await page.goto(`/dashboard/invoices/${id}/edit`);
  await page.getByRole("button", { name: /tambah item|add item/i }).click();
  const row = page.getByRole("row").last();
  await row.getByRole("button", { name: /pilih produk|choose a product/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Catalog item/ }).click();
  const price = row.getByRole("spinbutton", { name: /EUR/ });
  await expect(price).toHaveValue("");
  // An unpriced line stays incomplete even after the catalog switches to EUR.
  expect((await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "EUR" } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "Catalog item", exact: true })).toBeEnabled();
  await expect(price).toHaveValue("");
  await expect(page.getByRole("button", { name: /simpan perubahan|save changes/i })).toBeDisabled();
  await price.fill("9.99");
  await page.getByRole("button", { name: /simpan perubahan|save changes/i }).click();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + id);
  await page.getByRole("button", { name: /terbitkan faktur|issue invoice/i }).click();
  await expect(page.getByRole("button", { name: /terbitkan faktur|issue invoice/i })).toHaveCount(0);
  const saved = await page.request.get(`/api/v1/invoices/${id}`, { headers });
  expect((await saved.json()).data).toMatchObject({ currencyCode: "EUR", total: 1424, status: "sent" });
});
