import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("mobile handover deducts stock once and a stale catalog edit keeps the remaining stock", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Shipping-test-password", businessName: "Uji penyerahan",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const create = async (path: string, data: object) => {
    const response = await page.request.post("/api/v1/" + path, { headers, data });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  };
  const product = await create("products", { name: "Kain Kirim", unit: "pcs", price: 50000, currentStock: 5, trackStock: true });
  const customer = await create("customers", { name: "Penerima Uji" });
  const invoice = await create("invoices", { customerId: customer.id, issueDate: "2027-02-01", dueDate: "2027-02-04",
    items: [{ productId: product.id, description: "Kain Kirim", qty: 2, unitPrice: 50000 }] });
  expect((await page.request.patch("/api/v1/invoices/" + invoice.id + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
  const getStock = async () => (await (await page.request.get("/api/v1/products/" + product.id, { headers })).json()).data.currentStock;

  const catalog = await context.newPage();
  await catalog.goto("/dashboard/products");
  await catalog.getByRole("row").filter({ hasText: "Kain Kirim" }).getByRole("button", { name: /^edit$/i }).click();
  await expect(catalog.locator("#currentStock")).toHaveValue("5");

  await page.goto("/dashboard/delivery-notes");
  await page.getByRole("button", { name: "Buat Surat Jalan" }).first().click();
  const form = page.getByRole("dialog");
  await form.getByRole("combobox").first().click();
  await page.getByRole("option", { name: invoice.invoiceNumber }).click();
  await expect(form.getByPlaceholder("Nama penerima")).toHaveValue("Penerima Uji");
  await form.getByRole("button", { name: "Buat Surat Jalan" }).click();
  await expect(form).toHaveCount(0);
  await create("invoices/" + invoice.id + "/payments", { amount: 40000, date: "2027-02-02", method: "cash" });
  expect(await getStock()).toBe(5);
  await page.getByRole("button", { name: "Konfirmasi penyerahan" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText(/stok tersedia 5 pcs.*dikurangi 2 pcs/i);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await confirm.getByRole("button", { name: "Konfirmasi penyerahan" }).click();
  await expect(page.getByRole("button", { name: "Lihat penyerahan" })).toBeVisible();
  expect(await getStock()).toBe(3);
  await page.reload();
  await page.getByRole("button", { name: "Lihat penyerahan" }).click();
  await expect(page.getByRole("dialog")).toContainText("Stok keluar: 2");
  await create("invoices/" + invoice.id + "/payments", { amount: 60000, date: "2027-02-03", method: "cash" });
  await catalog.locator("#name").fill("Kain selesai dikirim");
  await catalog.getByRole("dialog").getByRole("button", { name: /simpan/i }).click();
  await expect.poll(async () => (await (await page.request.get("/api/v1/products/" + product.id, { headers })).json()).data.name,
    { timeout: 45000 }).toBe("Kain selesai dikirim");
  expect(await getStock()).toBe(3);
});
