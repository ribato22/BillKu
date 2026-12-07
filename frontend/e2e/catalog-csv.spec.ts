import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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

for (const kind of ["customers", "products"] as const) {
  test(`downloads only the invalid ${kind} rows and imports the corrected mobile download once`, async ({ page, context, baseURL }) => {
    const customers = kind === "customers";
    await context.addCookies([{ name: "NEXT_LOCALE", value: customers ? "id" : "en", url: baseURL! }]);
    const signup = await page.request.post("/api/v1/auth/register", { data: {
      businessName: "Toko CSV", email: randomUUID() + "@example.test", password: "BillKu-browser-test",
    } });
    expect(signup.ok()).toBe(true);
    const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
    const csv = customers
      ? 'nama;email;hp;alamat;npwp\r\nSatu;satu@example.test;;;\r\nGanda;satu@example.test;;;\r\n  =Cabang; SALAH ;+628123;"Gang ""A"", 2\nBlok B";0123'
      : 'unitCost;nama;harga;satuan\r\n0;Satu;500;pak\r\n0;Satu;500;pak\r\n50;"Kopi, ""Bali""";SALAH;dus';
    expect((await preview(page, kind, csv)).summary).toMatchObject({ ready: 1, duplicate: 1, invalid: 1 });
    const saveFile = page.getByRole("button", { name: /unduh baris yang perlu diperbaiki|download rows to correct/i });
    await expect(saveFile).toBeVisible();
    await confirmImport(page, kind);
    const [download] = await Promise.all([page.waitForEvent("download"), saveFile.tap()]);
    expect(download.suggestedFilename()).toBe("billku-" + kind + "-corrections.csv");
    const result = await readFile((await download.path())!, "utf8");
    expect(result.startsWith(customers ? "\ufeffBaris asal,Alasan perbaikan,nama,email,hp,alamat,npwp\r\n4," :
      "\ufeffSource row,Correction reason,unitCost,nama,harga,satuan\r\n4,")).toBe(true);
    expect(result).toContain(customers ? "Periksa format alamat email." : "Check the selling price.");
    expect(result).not.toMatch(/Satu|Ganda|satu@example/);
    expect(result).toContain(customers ? "'  =Cabang,\" SALAH \"," : '50,"Kopi, ""Bali""",SALAH,dus');
    const dialog = page.getByRole("dialog");
    const fixed = result.replace("SALAH", customers ? "cabang@example.test" : "2500");
    await dialog.locator('input[type="file"]').setInputFiles({ name: "koreksi.csv", mimeType: "text/csv", buffer: Buffer.from(fixed) });
    await expect(saveFile).toHaveCount(0);
    await dialog.getByRole("button", { name: /^(pratinjau|preview)$/i }).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    expect(await confirmImport(page, kind)).toMatchObject({ imported: 1, duplicate: 0 });
    expect((await preview(page, kind, fixed)).summary).toMatchObject({ ready: 0, duplicate: 1, invalid: 0 });
    await expect(saveFile).toHaveCount(0);
    const records = (await (await page.request.get("/api/v1/" + kind, { headers })).json()).data;
    expect(records).toHaveLength(2);
    expect(records).toContainEqual(expect.objectContaining(customers
      ? { name: "=Cabang", email: "cabang@example.test", phone: "+628123", address: 'Gang "A", 2\nBlok B', npwp: "0123" }
      : { name: 'Kopi, "Bali"', price: 2500, unitCost: 50, unit: "dus" }));
  });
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
