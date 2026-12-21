import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

async function setup(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Kedai Rona", password: "Struk-Kasir-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function post(path: string, data: object) {
    const res = await page.request.post("/api/v1/" + path, { headers, data });
    expect(res.ok(), path + " " + res.status()).toBe(true);
    return (await res.json()).data;
  }
  const shift = await post("pos/sessions/open", { openingCash: 25000 });
  const product = await post("products", { name: "Kopi susu", price: 25000, unitCost: 8600 });
  return { post, shift, product };
}

test("cashier assigns, changes and removes barcodes, with collision protection and manual fallback", async ({ page, baseURL }) => {
  const { post } = await setup(page, baseURL!);
  await post("products", { name: "Kopi hitam", price: 18000 });
  await page.addInitScript(() => { Object.defineProperty(window, "BarcodeDetector", { value: undefined }); });
  await page.goto("/dashboard/pos");
  const edit = page.getByRole("button", { name: "Atur barcode Kopi susu" });
  const dialog = page.getByRole("dialog");
  const field = dialog.getByRole("textbox", { name: "Barcode", exact: true });
  const save = dialog.getByRole("button", { name: "Simpan barcode" });
  await edit.click();
  await field.fill("000126");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Atur barcode Kopi hitam" }).click();
  await field.fill("000126");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText(/sudah dipakai/);
  await dialog.getByRole("button", { name: "Batal" }).click();
  await edit.click();
  await expect(field).toHaveValue("000126");
  await field.fill("000128");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Pindai barcode", exact: true }).click();
  await expect(dialog).toContainText(/manual/);
  await field.fill("000128");
  await field.press("Enter");
  await expect(page.getByRole("button", { name: /Keranjang.*1/ })).toBeVisible();
  await edit.click();
  await expect(field).toHaveValue("000128");
  await dialog.getByRole("button", { name: "Hapus barcode" }).click();
  await dialog.getByRole("button", { name: "Ya, hapus" }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await edit.click();
  await expect(field).toHaveValue("");
});

test("a camera scan adds once and releases the stream", async ({ page, baseURL }) => {
  const { post, product } = await setup(page, baseURL!);
  await post("pos/products/" + product.id + "/barcode", { barcode: "00201", expectedBarcode: null });
  await page.addInitScript(() => {
    Object.defineProperty(window, "BarcodeDetector", { value: class {
      async detect() { return [{ rawValue: "00201" }]; }
    } });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      const canvas = document.createElement("canvas");
      const stream = canvas.captureStream();
      canvas.getContext("2d")!.fillRect(0, 0, 10, 10);
      const track = stream.getTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); document.body.dataset.camera = track.readyState; };
      return stream;
    } });
  });
  await page.goto("/dashboard/pos");
  await page.getByRole("button", { name: "Pindai barcode", exact: true }).click();
  await page.getByRole("button", { name: "Buka kamera" }).click();
  await expect(page.getByRole("button", { name: /Keranjang.*1/ })).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-camera", "ended");
});

test("a historical POS receipt shares only customer details and prints at 58 and 80 mm", async ({ page, baseURL }) => {
  const { post, product, shift } = await setup(page, baseURL!);
  const receipt = await post("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "cash", cashReceived: 50000, discount: 3000, taxPercent: 10,
    items: [{ productId: product.id, productName: product.name, qty: 2, unitPrice: 25000, discount: 2000 }],
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async ({ text }: ShareData) => {
      if (!document.body.dataset.shared) throw new DOMException("Canceled", "AbortError");
      document.body.dataset.shared = text;
    } });
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { document.body.dataset.copied = text; },
    } });
    window.print = () => { document.body.dataset.printed = "yes"; };
  });
  await page.goto("/dashboard/pos");
  await page.getByRole("button", { name: /Riwayat/ }).first().click();
  await page.getByRole("button", { name: new RegExp(receipt.receiptNumber) }).first().click();
  const dialog = page.getByRole("dialog", { name: "Struk kasir" });
  const share = dialog.getByRole("button", { name: "Bagikan struk" });
  await share.click();
  const body = page.locator("body");
  await expect(body).not.toHaveAttribute("data-copied");
  await body.evaluate(node => { node.dataset.shared = "ready"; });
  await share.click();
  await dialog.getByRole("button", { name: "Salin struk" }).click();
  const text = await body.getAttribute("data-copied");
  expect(text).toEqual(await body.getAttribute("data-shared"));
  for (const s of [receipt.receiptNumber, "WIB", "Kedai Rona", "Kopi susu", "4.500", "49.500", "Kembalian", "500"]) {
    expect(text).toContain(s);
  }
  for (const s of [product.id, shift.id, "8.600", "@example.test"]) expect(text).not.toContain(s);
  await dialog.getByRole("button", { name: "Cetak struk" }).click();
  await expect(body).toHaveAttribute("data-printed", "yes");
  for (const width of [58, 80]) {
    await dialog.getByRole("combobox", { name: "Lebar kertas" }).selectOption(String(width));
    await page.emulateMedia({ media: "print" });
    const roll = dialog.locator("article");
    await expect(roll).toContainText(receipt.receiptNumber);
    expect(await roll.evaluate(el => el.getBoundingClientRect().width * 25.4 / 96)).toBeCloseTo(width, 0);
    expect(await roll.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
    expect(await body.innerText()).not.toMatch(/Keranjang|Buka sif|Cetak struk|Kopi hitam/);
    await page.emulateMedia({ media: "screen" });
  }
});
