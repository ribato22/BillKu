import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function shop(page: Page) {
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-fraction-test", businessName: "Studio Ukur",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  async function post(path: string, data: object) {
    const response = await page.request.post("/api/v1" + path, { headers, data });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).data;
  }
  const customer = await post("/customers", { name: "Toko Ukur" });
  return { post, customer, headers };
}

test("a fractional draft previews and saves the same amount down to one rupiah", async ({ page }) => {
  const { post, headers } = await shop(page);
  await post("/products", { name: "Kain per meter", price: 50 });
  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Toko Ukur" }).click();
  await page.getByRole("button", { name: /tambah item|add item/i }).click();
  const row = page.getByRole("row").last();
  await row.getByRole("button", { name: /pilih produk|choose a product/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Kain per meter/ }).click();
  const qty = row.getByRole("spinbutton");
  await qty.fill("1.15");
  await expect(row).toContainText(/Rp\s*58/);
  const creation = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/invoices"));
  await page.getByRole("button", { name: /simpan draf|save draft/i }).click();
  const created = (await (await creation).json()).data;
  expect(created).toMatchObject({ subtotal: 58, total: 58, items: [{ qty: 1.15, total: 58 }] });
  await expect(page).toHaveURL(url => url.pathname.endsWith("/" + created.id));
  await page.goto("/dashboard/invoices/" + created.id + "/edit");
  await qty.fill("0.29");
  await expect(row).toContainText(/Rp\s*15/);
  await page.getByRole("button", { name: /simpan perubahan|save changes/i }).click();
  await expect(page).toHaveURL(url => url.pathname.endsWith("/" + created.id));
  const saved = await page.request.get("/api/v1/invoices/" + created.id, { headers });
  expect((await saved.json()).data).toMatchObject({ subtotal: 15, total: 15, items: [{ qty: 0.29, total: 15 }] });
});

test("a metadata edit preserves historic line amounts and replacing items reprices the whole draft", async ({ page }) => {
  const { post, customer } = await shop(page);
  const draft = await post("/invoices", {
    customerId: customer.id, issueDate: "2026-01-01", dueDate: "2026-02-01",
    items: [{ description: "Kain", qty: 1.15, unitPrice: 50 }, { description: "Pita", qty: 1, unitPrice: 10 }],
  });
  // The old release stored 57 for the first line. Serve that snapshot on reads.
  const endpoint = "**/api/v1/invoices/" + draft.id;
  await page.route(endpoint, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const historic = { ...draft, subtotal: 67, total: 67, items: [
      { ...draft.items[0], total: 57 }, draft.items[1],
    ] };
    await route.fulfill({ json: { data: historic } });
  });
  const edit = "/dashboard/invoices/" + draft.id + "/edit";
  await page.goto(edit);
  await expect(page.getByRole("row").nth(1)).toContainText(/Rp\s*57/);
  await page.getByRole("row").nth(2).getByRole("spinbutton").fill("2");
  await expect(page.getByRole("row").nth(1)).toContainText(/Rp\s*58/);
  await expect(page.getByText("Total", { exact: true }).last().locator("..")).toContainText(/Rp\s*78/);
  await page.getByRole("row").nth(2).getByRole("spinbutton").fill("1");
  await expect(page.getByRole("row").nth(1)).toContainText(/Rp\s*57/);
  await page.locator("textarea").fill("Kirim hari Jumat");
  const editing = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith("/" + draft.id));
  await page.getByRole("button", { name: /simpan perubahan|save changes/i }).click();
  const payload = (await editing).postDataJSON();
  expect(payload.notes).toBe("Kirim hari Jumat");
  expect(payload).not.toHaveProperty("items");
});

test("quotation preview and recurring totals use the amount rounded for each line", async ({ page }) => {
  const { post, customer, headers } = await shop(page);
  await page.goto("/dashboard/quotations");
  await page.getByRole("button", { name: /buat penawaran|create quotation/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").first().click();
  await page.getByRole("option", { name: customer.name }).click();
  await dialog.getByPlaceholder(/^(deskripsi|description)$/i).fill("Kain");
  await dialog.getByRole("spinbutton").fill("1.15");
  await dialog.getByPlaceholder(/harga satuan|unit price/i).fill("50");
  await expect(dialog.getByText(/total penawaran|total quotation/i).locator("..")).toContainText(/Rp\s*58/);
  await dialog.getByRole("button", { name: /buat penawaran|create quotation/i }).click();
  await expect(page.getByRole("row").filter({ hasText: customer.name })).toContainText(/Rp\s*58/);

  const item = { description: "Pita", qty: 1.15, unitPrice: 50 };
  const template = await post("/recurring-invoices", { customerId: customer.id, currencyCode: "IDR",
    nextDueDate: "2099-01-01", frequency: "monthly", taxEnabled: true, taxRateBps: 1000, items: [item, item],
  });
  await page.goto("/dashboard/recurring");
  // 58 + 58 plus 12 in VAT.
  await expect(page.getByText(/per invoice/i)).toContainText(/Rp\s*128/);
  const generating = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/" + template.id + "/generate"));
  await page.getByRole("button", { name: /Generate/ }).click();
  expect((await generating).ok()).toBe(true);
  const generated = await page.request.get("/api/v1/invoices", { headers });
  expect((await generated.json()).data).toMatchObject([{ subtotal: 116, taxAmount: 12, total: 128 }]);
});
