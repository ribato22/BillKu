import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
});

test("queued USD discounts sync in cents and edits reject finer precision", async ({ page, context }) => {
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-discount-test", businessName: "Studio Sore",
  } });
  expect(registration.ok()).toBe(true);
  const { accessToken, business } = (await registration.json()).data;
  const headers = { Authorization: "Bearer " + accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Kedai Sore" } });
  expect(customer.ok()).toBe(true);
  await page.goto("/dashboard/invoices/new");
  await expect(page.locator("#invoice-tax-rate")).toBeVisible();
  await context.setOffline(true);
  await page.evaluate(async ({ businessId, customerId }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("BillKuDB:" + businessId);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("syncQueue", "readwrite");
        tx.objectStore("syncQueue").add({
          entityId: crypto.randomUUID(), entityType: "invoice", operation: "create", attempts: 0, createdAt: new Date(),
          data: { customerId, issueDate: "2026-06-01", dueDate: "2026-06-30",
            currencyCode: "USD", currencyMinorUnit: 2, subtotal: 1234, taxEnabled: true, taxRateBps: 1000,
            discountType: "amount", discountValue: 129, discountAmount: 129, tax: 111, total: 1216,
            items: [{ productName: "Label", quantity: 1, unitPrice: 1234, total: 1234 }],
          },
        });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, { businessId: business.id, customerId: (await customer.json()).data.id });
  await context.setOffline(false);
  await page.reload();
  const list = async () => (await (await page.request.get("/api/v1/invoices", { headers })).json()).data;
  await expect.poll(list).toHaveLength(1);
  const [invoice] = await list();
  expect(invoice).toMatchObject({ currencyCode: "USD", discountAmount: 129, taxAmount: 111, total: 1216 });
  await page.goto("/dashboard/invoices/" + invoice.id + "/edit");
  const discount = page.getByRole("textbox", { name: "Diskon", exact: true });
  const save = page.getByRole("button", { name: "Simpan perubahan", exact: true });
  await expect(discount).toHaveValue("1.29");
  await discount.fill("1.299");
  await expect(save).toBeDisabled();
  await discount.fill("1,30");
  await expect(save).toBeEnabled();
  await expect(page.getByText(/^US\$\s?12,14$/)).toBeVisible();
});

test("discounts survive offline edits and reload and reduce the taxable subtotal before saving", async ({ page, context }) => {
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-discount-test", businessName: "Studio Pagi",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Label", price: 125000 } });
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Kedai Sore" } });
  expect(product.ok() && customer.ok()).toBe(true);

  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Kedai Sore" }).click();
  await page.getByRole("button", { name: "Tambah Item" }).click();
  await page.getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /label/i }).click();
  const kind = page.getByRole("combobox", { name: "Jenis diskon" });
  const discount = page.getByRole("textbox", { name: "Diskon", exact: true });
  const create = page.getByRole("button", { name: "Simpan draf", exact: true });
  const update = page.getByRole("button", { name: "Simpan perubahan", exact: true });
  await expect(kind).toHaveValue("percent");
  await page.locator("#invoice-tax-rate").fill("11");
  await discount.fill("101");
  await expect(create).toBeDisabled();
  await expect(discount).toHaveAttribute("aria-invalid", "true");
  await context.setOffline(true);
  await discount.fill("10");
  await context.setOffline(false);
  await page.reload();
  await expect(discount).toHaveValue("10");
  await expect(page.getByText(/^Rp\s?124\.875$/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await create.click();
  await expect(page).toHaveURL(url => /^\/dashboard\/invoices\/(?!new$)[^/]+$/.test(url.pathname));
  const detail = new URL(page.url()).pathname;
  async function read() {
    const result = await page.request.get("/api/v1" + detail.slice("/dashboard".length), { headers });
    expect(result.ok()).toBe(true);
    return (await result.json()).data;
  }
  expect(await read()).toMatchObject({ discountType: "percent", discountValue: 10, discountAmount: 12500, taxAmount: 12375, total: 124875 });

  await page.goto(detail + "/edit");
  await expect(discount).toHaveValue("10");
  await kind.selectOption("amount");
  await discount.fill("125001");
  await expect(update).toBeDisabled();
  await discount.fill("10000");
  await page.reload();
  await expect(kind).toHaveValue("amount");
  await expect(discount).toHaveValue("10000");
  await expect(page.getByText(/^Rp\s?127\.650$/)).toBeVisible();
  await update.click();
  await expect(page).toHaveURL(url => url.pathname === detail);
  expect(await read()).toMatchObject({ discountType: "amount", discountAmount: 10000, taxAmount: 12650, total: 127650 });

  await page.goto(detail + "/edit");
  await expect(discount).toHaveValue("10000");
  await discount.fill("");
  await update.click();
  await expect(page).toHaveURL(url => url.pathname === detail);
  expect(await read()).toMatchObject({ discountAmount: 0, taxAmount: 13750, total: 138750 });
});
