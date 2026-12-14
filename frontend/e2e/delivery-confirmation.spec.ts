import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("correcting a mobile handover restores stock and invoice delivery capacity while keeping the installment receipt", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Correct-shipment-test", businessName: "Koreksi kiriman",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const post = async (path: string, data: object) => {
    const response = await page.request.post("/api/v1/" + path, { headers, data });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).data;
  };
  const get = async (path: string) => {
    const response = await page.request.get("/api/v1/" + path, { headers });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).data;
  };
  const product = await post("products", { name: "Buku", price: 1000, unit: "pcs", currentStock: 5, trackStock: true });
  const customer = await post("customers", { name: "Toko Utama" });
  const invoice = await post("invoices", { customerId: customer.id, issueDate: "2027-02-01", dueDate: "2027-02-10",
    items: [{ productId: product.id, description: product.name, qty: 5, unitPrice: 1000 }] });
  const id = invoice.id;
  expect((await page.request.patch("/api/v1/invoices/" + id + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
  await post("invoices/" + id + "/payments", { amount: 1000, date: "2027-02-02", method: "cash" });
  const before = await get("invoices/" + id);
  const note = await post("delivery-notes", { invoiceId: id, recipient: "Toko Utama", deliveryDate: "2027-02-02",
    items: [{ invoiceItemId: before.items[0].id, description: product.name, qty: 3, unit: "pcs" }] });
  await post("delivery-notes/" + note.id + "/confirm", {});
  expect((await get("products/" + product.id)).currentStock).toBe(2);
  await page.goto("/dashboard/invoices/" + id);
  await page.getByText("Penyerahan barang", { exact: true }).click();
  await expect(page.getByText("3 dari 5 diserahkan · 2 tersisa")).toBeVisible();
  await page.getByRole("link", { name: "Buka surat jalan faktur ini" }).click();
  await page.getByRole("button", { name: "Lihat penyerahan" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Koreksi jumlah" }).click();
  await dialog.getByRole("spinbutton", { name: /yang benar-benar diserahkan/ }).fill("2");
  await dialog.getByRole("textbox", { name: "Alasan koreksi" }).fill("Penerima menghitung dua buku");
  await expect(dialog.getByText("Stok kembali: 1")).toBeVisible();
  await dialog.getByRole("button", { name: "Simpan koreksi" }).click();
  await expect(dialog.getByText("Jumlah setelah koreksi: 2 pcs")).toBeVisible();
  await dialog.getByText("Riwayat koreksi (1)").click();
  await expect(dialog.getByText("Penerima menghitung dua buku")).toBeVisible();
  await page.goto("/dashboard/invoices/" + id);
  await page.getByText("Penyerahan barang", { exact: true }).click();
  await expect(page.getByText("2 dari 5 diserahkan · 3 tersisa")).toBeVisible();
  expect((await get("products/" + product.id)).currentStock).toBe(3);
  const after = await get("invoices/" + id);
  expect(after.payments).toEqual(before.payments);
  expect(after.remaining).toBe(before.remaining);
});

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
  await expect(catalog.locator("#currentStock")).not.toBeEditable();
  await expect(catalog.getByRole("dialog").getByRole("link", { name: "Buka Stok" })).toHaveAttribute("href", "/dashboard/stock");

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
  await context.setOffline(true);
  await catalog.locator("#name").fill("Kain selesai dikirim");
  await catalog.getByRole("dialog").getByRole("button", { name: /simpan/i }).click();
  await expect(catalog.getByRole("dialog")).toHaveCount(0);
  const edit = context.waitForEvent("request", req => req.method() === "PATCH" && req.url().endsWith("/products/" + product.id));
  await context.setOffline(false);
  const payload = (await edit).postDataJSON();
  expect(payload).not.toHaveProperty("currentStock");
  expect(payload).not.toHaveProperty("unitCost");
  expect(payload).not.toHaveProperty("unitCostCurrencyCode");
  await expect.poll(async () => (await (await page.request.get("/api/v1/products/" + product.id, { headers })).json()).data.name,
    { timeout: 45000 }).toBe("Kain selesai dikirim");
  expect(await getStock()).toBe(3);
});
