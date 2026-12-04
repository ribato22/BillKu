import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function preview(page: Page, section: "customers" | "products", csv: string) {
  await page.goto("/dashboard/" + section);
  await page.getByRole("button", { name: /impor csv|import csv/i }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/berkas csv|csv file/i).setInputFiles({
    name: section + ".csv", mimeType: "text/csv", buffer: Buffer.from(csv),
  });
  const reply = page.waitForResponse(r => r.url().endsWith("/" + section + "/import/preview") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: /pratinjau|preview/i }).click();
  const response = await reply;
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}

async function confirmImport(page: Page, section: string) {
  const reply = page.waitForResponse(r => r.url().endsWith("/" + section + "/import/confirm") && r.request().method() === "POST");
  await page.getByRole("dialog").getByRole("button", { name: /simpan|save/i }).click();
  const response = await reply;
  expect(response.status()).toBe(200);
  return (await response.json()).data.summary;
}

test("a shop imports a spreadsheet on a phone, previews errors and invoices the customer at the imported price", async ({ page }) => {
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Toko Impor", email: `impor-${randomUUID()}@example.test`, password: "BillKu-browser-test",
  } });
  expect(signup.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  async function list(section: string) {
    const response = await page.request.get("/api/v1/" + section, { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }

  const customers = '\uFEFFnama,email,alamat\r\n"Toko Mawar",mawar@example.test,"Jl. Mawar, Blok A"\r\n,broken@example.test,Kota';
  const products = 'nama;harga;satuan\r\n"Jasa cetak";12500;lembar\r\nSalah harga;abc;buah';
  expect((await preview(page, "customers", customers)).summary).toMatchObject({ ready: 1, invalid: 1 });
  await expect(page.getByRole("dialog").getByText("Jl. Mawar, Blok A", { exact: false }).first()).toBeVisible();
  expect(await list("customers")).toHaveLength(0);
  expect(await confirmImport(page, "customers")).toMatchObject({ imported: 1, invalid: 1 });
  const [customer] = await list("customers");
  expect(customer).toMatchObject({ name: "Toko Mawar", address: "Jl. Mawar, Blok A" });

  expect((await preview(page, "products", products)).summary).toMatchObject({ ready: 1, invalid: 1 });
  await expect(page.getByRole("dialog").getByText(/12[.,]500/).first()).toBeVisible();
  expect(await list("products")).toHaveLength(0);
  expect(await confirmImport(page, "products")).toMatchObject({ imported: 1, invalid: 1 });
  expect(await list("products")).toEqual([expect.objectContaining({ name: "Jasa cetak", price: 12500 })]);

  expect((await preview(page, "customers", customers)).summary).toMatchObject({ ready: 0, duplicate: 1, invalid: 1 });
  expect((await preview(page, "products", products)).summary).toMatchObject({ ready: 0, duplicate: 1, invalid: 1 });
  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Toko Mawar" }).click();
  await page.getByRole("button", { name: /tambah item|add item/i }).click();
  const item = page.getByRole("row").last();
  await item.getByRole("button", { name: /pilih produk|choose a product/i }).click();
  await dialog.getByRole("button", { name: /Jasa cetak/i }).click();
  await item.getByRole("spinbutton").fill("2");
  const reply = page.waitForResponse(r => r.url().endsWith("/api/v1/invoices") && r.request().method() === "POST");
  await page.getByRole("button", { name: /simpan draf|save draft/i }).tap();
  expect((await reply).status()).toBe(201);
  const [invoice] = await list("invoices");
  expect(invoice).toMatchObject({ customerId: customer.id, currencyCode: "IDR", total: 25000 });
});
