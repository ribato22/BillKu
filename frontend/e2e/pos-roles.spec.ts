import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 740 } });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const password = "Tes-Kasir-26";

async function join(owner: Page, page: Page, role: "cashier" | "supervisor") {
  const email = randomUUID() + "@example.test";
  await owner.goto("/dashboard/team");
  await owner.locator("#invite-email").fill(email);
  await owner.locator("#invite-role").selectOption(role);
  await expect(owner.locator("#invite-access")).toContainText(role === "cashier" ? "harga katalog" : "retur");
  await button(owner, "Undang").click();
  const link = owner.locator("#invite-link");
  await expect(link).toBeVisible();
  const first = await link.inputValue();
  const pending = owner.getByRole("listitem").filter({ hasText: email });
  await pending.getByRole("button", { name: "Buat tautan baru" }).click();
  await expect(link).toHaveValue(/accept-invite#token=/);
  await expect(link).not.toHaveValue(first);
  await page.goto(await link.inputValue());
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  const active = page.waitForRequest(req => req.url().endsWith("/pos/sessions/active") && !!req.headers().authorization);
  await page.locator("button[type=submit]").click();
  await expect(page).toHaveURL(/\/dashboard\/pos$/);
  const headers = { Authorization: (await active).headers().authorization };
  await page.getByLabel("Uang awal").fill("50000");
  await button(page, "Buka sif").click();
  await expect(button(page, "Tutup sif")).toBeVisible();
  const response = await page.request.get("/api/v1/pos/sessions/active", { headers });
  expect(response.ok()).toBe(true);
  return { email, headers, shift: (await response.json()).data };
}

async function receipt(page: Page, number: string) {
  await button(page, "Riwayat").click();
  await page.getByLabel("Cari nomor struk").fill(number);
  await page.getByRole("button", { name: new RegExp(number) }).click();
  await expect(page.getByRole("article")).toContainText(number);
}

test("owner delegates catalog checkout, supervisor handles peer returns and voids, revocation ends access",
  async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(100_000);
    const locale = [{ name: "NEXT_LOCALE", value: "id", url: baseURL! }];
    await owner.context().addCookies(locale);
    const registration = await owner.request.post("/api/v1/auth/register", { data: {
      email: randomUUID() + "@example.test", businessName: "Kedai Tim", password,
    } });
    expect(registration.ok()).toBe(true);
    const ownerHeaders = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
    const product = (await (await owner.request.post("/api/v1/products", { headers: ownerHeaders, data: {
      name: "Teh", price: 10000, unitCost: 4000, trackStock: true, currentStock: 3,
    } })).json()).data;
    const options = { baseURL, viewport: { width: 360, height: 740 }, serviceWorkers: "block" as const };
    const counter = await browser.newContext(options);
    const management = await browser.newContext(options);
    try {
      await counter.addCookies(locale);
      await management.addCookies(locale);
      const cashier = await counter.newPage();
      const { headers, shift, email } = await join(owner, cashier, "cashier");
      const path = "/api/v1/pos/sessions/" + shift.id;
      const items = [{ productId: product.id, productName: "Teh", qty: 1, unitPrice: 10000 }];
      expect((await cashier.request.post(path + "/drawer", { headers, data: {} })).status()).toBe(403);
      expect((await cashier.request.post(path + "/transactions", {
        headers, data: { requestId: randomUUID(), discount: 1, items },
      })).status()).toBe(400);
      await expect(button(cashier, "Kelola uang laci")).toHaveCount(0);
      await expect(button(cashier, "Atur barcode Teh")).toHaveCount(0);
      await button(cashier, "Tambah Teh").first().click();
      await cashier.getByRole("button", { name: /Keranjang/ }).last().click();
      await expect(cashier.getByLabel("Diskon transaksi")).toHaveCount(0);
      await expect(cashier.getByLabel("Rekening penerima")).toHaveCount(0);
      await cashier.getByLabel("Uang diterima").fill("10000");
      const posted = cashier.waitForResponse(res => res.url().endsWith(path + "/transactions") && res.request().method() === "POST");
      await cashier.getByRole("button", { name: /^Bayar/ }).last().click();
      const sale = (await (await posted).json()).data;
      expect(sale.total).toBe(10000);
      await expect(button(cashier, "Kelola struk")).toHaveCount(0);
      await button(cashier, "Selesai").click();
      await receipt(cashier, sale.receiptNumber);
      await expect(button(cashier, "Kelola struk")).toHaveCount(0);
      await cashier.evaluate(() => { window.print = () => { document.body.dataset.printed = "yes"; }; });
      await button(cashier, "Cetak struk").click();
      await expect(cashier.locator("body")).toHaveAttribute("data-printed", "yes");
      const access = "/api/v1/pos/transactions/" + sale.id + "/adjustments";
      expect((await cashier.request.get(access, { headers })).status()).toBe(403);
      const duplicate = await cashier.request.post(path + "/transactions", {
        headers, data: { requestId: randomUUID(), cashReceived: 10000, items },
      });
      expect(duplicate.ok()).toBe(true);

      const supervisor = await management.newPage();
      const manager = await join(owner, supervisor, "supervisor");
      await receipt(supervisor, sale.receiptNumber);
      await button(supervisor, "Kelola struk").click();
      await expect(button(supervisor, "Koreksi")).toHaveCount(0);
      await button(supervisor, "Retur barang").click();
      await supervisor.getByLabel("Jumlah retur Teh").fill("1");
      await button(supervisor, "Tinjau perubahan").click();
      await supervisor.getByLabel("Alasan internal").fill("Barang dikembalikan");
      await button(supervisor, "Catat retur dan refund").click();
      await expect(supervisor.getByRole("dialog").getByRole("list")).toContainText("Barang dikembalikan");
      await expect(button(supervisor, "Batalkan retur")).toHaveCount(0);
      const drawer = await supervisor.request.get("/api/v1/pos/sessions/active", { headers: manager.headers });
      expect((await drawer.json()).data).toMatchObject({ expectedCash: 40000, totalTx: 0 });
      await supervisor.reload();
      await receipt(supervisor, (await duplicate.json()).data.receiptNumber);
      await button(supervisor, "Kelola struk").click();
      await button(supervisor, "Batalkan transaksi").click();
      await button(supervisor, "Tinjau perubahan").click();
      await supervisor.getByLabel("Alasan internal").fill("Struk ganda");
      await button(supervisor, "Ya, batalkan transaksi").click();
      await expect(supervisor.getByRole("dialog").getByRole("list")).toContainText("Struk ganda");
      const stock = await owner.request.get("/api/v1/products/" + product.id, { headers: ownerHeaders });
      expect((await stock.json()).data.currentStock).toBe(3);

      await owner.reload();
      const member = owner.getByRole("listitem").filter({ hasText: email });
      await expect(member.getByRole("combobox")).toHaveValue("cashier");
      owner.once("dialog", dialog => dialog.accept());
      await member.getByRole("button", { name: "Hapus dari tim" }).click();
      await expect(owner.getByLabel("Peran " + email)).toHaveCount(0);
      await expect.poll(async () => (await cashier.request.get("/api/v1/pos/sessions/active", { headers })).status()).toBe(401);
      await cashier.reload();
      await expect(cashier).toHaveURL(/\/login(?:\?|$)/);
    } finally {
      await counter.close();
      await management.close();
    }
  });
