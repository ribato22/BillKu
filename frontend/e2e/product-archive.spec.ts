import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const catalog = "/dashboard/products";
const name = "Biji kopi Gayo";
const row = (page: Page) => page.getByRole("row").filter({ hasText: name });

async function setup(page: Page, baseURL: string, currentStock: number) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const register = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Toko Gayo", password: "BillKu-archive-test",
  } });
  expect(register.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await register.json()).data.accessToken };
  const response = await page.request.post("/api/v1/products", { headers, data: {
    name, price: 25000, trackStock: true, currentStock, unitCost: 10000,
  } });
  expect(response.ok()).toBe(true);
  const { id } = (await response.json()).data;
  await page.goto(catalog);
  await expect(row(page)).toContainText("Tersinkron");
  return { headers, endpoint: "/api/v1/products/" + id };
}

test("mobile archive keeps inventory and cards but hides a product from new invoices until restored", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { headers, endpoint } = await setup(page, baseURL!, 3);
  const archive = row(page).getByRole("button", { name: "Arsipkan" });
  const dialog = page.getByRole("dialog");
  await expect(row(page).getByRole("button", { name: "Hapus" })).toBeDisabled();
  await row(page).getByRole("button", { name: "Edit" }).click();
  await expect(dialog.locator("#trackStock")).toBeDisabled();
  await expect(dialog).toContainText(/pelacakan stok tetap aktif/i);
  await dialog.getByRole("button", { name: "Batal" }).click();
  await context.setOffline(true);
  await expect(archive).toBeDisabled();
  await context.setOffline(false);
  await archive.click();
  await expect(dialog).toContainText(name);
  await expect(dialog).toContainText("3 pcs");
  await dialog.getByRole("button", { name: "Arsipkan", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  await page.getByRole("tab", { name: /Arsip/ }).click();
  await expect(row(page).getByRole("button", { name: "Pulihkan" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const report = async () => (await (await page.request.get("/api/v1/reports/balance-sheet", { headers })).json()).data;
  expect((await report()).assets.inventory).toBe(30000);
  await page.goto("/dashboard/stock");
  await expect(row(page)).toContainText(/diarsipkan/i);
  await expect(row(page)).toContainText(/30[.,]000/);
  await row(page).getByRole("button", { name: "Kartu stok" }).click();
  await expect(dialog).toContainText("Saldo awal");
  async function picker() {
    await page.goto("/dashboard/invoices/new");
    await page.getByRole("button", { name: /tambah item/i }).click();
    await page.getByRole("button", { name: /pilih produk/i }).last().click();
  }
  await picker();
  await expect(dialog).toContainText(/belum ada produk/i);
  await expect(dialog).not.toContainText(name);
  await page.goto(catalog);
  await page.getByRole("tab", { name: /Arsip/ }).click();
  // The server restored it. A lost reply must trigger a read, never another PATCH.
  let writes = 0;
  await page.route("**" + endpoint + "/archive", async route => {
    writes++;
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await saved.dispose();
    await route.abort("connectionreset");
  });
  await row(page).getByRole("button", { name: "Pulihkan" }).click();
  await dialog.getByRole("button", { name: "Pulihkan", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  await page.getByRole("tab", { name: /Aktif/ }).click();
  await expect(row(page)).toContainText("Tersinkron");
  expect(writes).toBe(1);
  await picker();
  await expect(dialog).toContainText(name);
  expect((await report()).assets.inventory).toBe(30000);
});

test("a stock increase while offline keeps tracking on and preserves other queued product edits", async ({ page, context, baseURL }) => {
  const { headers, endpoint } = await setup(page, baseURL!, 0);
  const edit = row(page).getByRole("button", { name: "Edit", exact: true });
  await edit.click();
  await context.setOffline(true);
  const dialog = page.getByRole("dialog");
  await dialog.locator("#trackStock").uncheck();
  await dialog.locator("#price").fill("26000");
  await dialog.getByRole("button", { name: "Simpan" }).click();
  await expect(row(page)).toContainText("Menunggu");
  await expect(row(page).getByRole("button", { name: "Arsipkan" })).toBeDisabled();
  const change = await page.request.post(endpoint + "/adjust-stock", { headers,
    data: { requestId: randomUUID(), expectedStock: 0, adjustment: 5, reason: "Koreksi hitung" } });
  expect(change.ok()).toBe(true);
  await context.setOffline(false);
  await expect(page.getByText(/pelacakan stok.*tetap aktif/i).first()).toBeVisible();
  await expect(row(page)).toContainText("Tersinkron");
  await expect.poll(async () => (await (await page.request.get(endpoint, { headers })).json()).data)
    .toMatchObject({ price: 26000, currentStock: 5, trackStock: true });
  await page.reload();
  await edit.click();
  await expect(dialog.locator("#trackStock")).toBeChecked();
  await expect(dialog.locator("#currentStock")).toHaveValue("5");
});
