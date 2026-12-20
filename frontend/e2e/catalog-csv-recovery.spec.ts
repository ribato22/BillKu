import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-catalog-csv-test";
async function owner(page: Page) {
  const result = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Toko Impor", password,
  } });
  expect(result.ok()).toBe(true);
  return { Authorization: "Bearer " + (await result.json()).data.accessToken };
}

async function member(page: Page, headers: { Authorization: string }, role: "staff" | "admin") {
  const email = randomUUID() + "@example.test";
  const invite = await page.request.post("/api/v1/team/invite", { headers, data: { email, role } });
  expect(invite.ok()).toBe(true);
  const path = (await invite.json()).data.invitePath;
  const token = new URLSearchParams(path.split("#")[1]).get("token");
  expect((await page.request.post("/api/v1/auth/accept-invite", { data: { email, password, token } })).ok()).toBe(true);
}

async function chooseFile(page: Page, csv: string) {
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^(CSV file|Berkas CSV)$/i).setInputFiles({ name: "katalog.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await dialog.getByRole("button", { name: /^(preview|pratinjau)$/i }).click();
}

test.use({ viewport: { width: 320, height: 695 } });
test("a stale product preview and a lost confirmation recover without creating duplicate entries", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const headers = await owner(page);
  await page.goto("/dashboard/products");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog");
  await chooseFile(page, 'name,price,unitCost\r\n"Kopi, Susu",19,0');
  await expect(dialog.getByRole("listitem")).toContainText(/IDR\s*19/);
  expect((await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } })).ok()).toBe(true);
  await dialog.getByRole("button", { name: "Save 1 row" }).click();
  await expect(dialog.getByRole("alert")).toContainText(/business currency or data changed/i);
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await dialog.getByRole("button", { name: /^preview$/i }).click();
  await expect(dialog.getByRole("listitem")).toContainText(/USD\s*19.00/);
  const button = dialog.getByRole("button", { name: "Save 1 row" });
  const visible = await button.boundingBox();
  expect(visible).not.toBeNull();
  expect(visible!.x + visible!.width).toBeLessThanOrEqual(320);
  expect(visible!.y + visible!.height).toBeLessThanOrEqual(695);
  await page.route("**/products/import/confirm", async route => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.abort();
  }, { times: 1 });
  await button.focus();
  await button.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText(/save result could not be confirmed/i);
  await dialog.getByRole("button", { name: /^preview$/i }).click();
  await expect(dialog.getByRole("listitem")).toContainText(/duplicate/i);
  await expect(button).toHaveCount(0);
  await dialog.getByRole("button", { name: /cancel/i }).click();
  const row = page.getByRole("row").filter({ hasText: "Kopi, Susu" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(/19[.,]00/);
  await expect(row).toContainText(/acquisition cost/i);
  await row.getByRole("button", { name: /^edit$/i }).click();
  await expect(page.getByRole("dialog").locator("#unitCost")).toHaveValue("0");
  const response = await page.request.get("/api/v1/products", { headers });
  expect((await response.json()).data).toEqual([expect.objectContaining({ price: 1900, unitCost: 0, trackStock: false })]);
});

test("a confirmed import preserves the result when the connection goes offline before catalog refresh", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await owner(page);
  await page.goto("/dashboard/products");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog");
  await chooseFile(page, "name,price\nTepung,25000");
  await page.route("**/products/import/confirm", async route => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await context.setOffline(true);
    await route.fulfill({ response: committed });
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Save 1 row" }).click();
  await expect(dialog.getByRole("listitem")).toContainText("Saved");
  await expect(dialog.getByRole("alert")).toContainText(/list on this page could not be refreshed/i);
  await context.setOffline(false);
  await dialog.getByRole("button", { name: "Refresh list" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Tepung" })).toHaveCount(1);
});

test("admin templates omit acquisition cost, malformed CSV is actionable, and staff only read the catalog", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const headers = await owner(page);
  await member(page, headers, "admin");
  await page.goto("/dashboard/products");
  await page.getByRole("button", { name: "Impor CSV" }).click();
  const dialog = page.getByRole("dialog");
  const example = await dialog.getByRole("link", { name: "Unduh contoh CSV" }).getAttribute("href");
  expect(decodeURIComponent(example!)).not.toMatch(/unitCost/);
  await chooseFile(page, 'name;price\n"teh;21000');
  await expect(dialog.getByRole("alert")).toContainText(/kutip/i);
  await chooseFile(page, "name,price,unitCost\nRahasia,19,8");
  await expect(dialog.getByRole("alert")).toContainText(/kolom harga perolehan/i);
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await chooseFile(page, "nama;harga;satuan\nKue;1000;pak");
  await expect(dialog.getByRole("listitem")).toContainText("Siap disimpan");
  let confirms = 0;
  let refreshes = 0;
  page.on("request", request => {
    if (request.url().endsWith("/products/import/confirm")) confirms++;
  });
  await page.route("**/products?includeArchived=true&page=1&pageSize=100", route => {
    if (confirms && ++refreshes === 1) return route.fulfill({ status: 500 });
    return route.continue();
  });
  await dialog.getByRole("button", { name: "Simpan 1 baris" }).click();
  await expect(dialog.getByRole("listitem")).toContainText("Tersimpan");
  await dialog.getByRole("button", { name: "Selesai" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Kue" })).toBeVisible();
  expect(refreshes).toBeGreaterThanOrEqual(2);
  expect(confirms).toBe(1);
  await member(page, headers, "staff");
  for (const catalog of ["products", "customers"]) {
    await page.goto("/dashboard/" + catalog);
    await expect(page.getByRole("heading", { name: catalog === "products" ? "Produk" : "Pelanggan", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Impor CSV" })).toHaveCount(0);
  }
});
