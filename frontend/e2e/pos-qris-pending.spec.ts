import { expect, test } from "@playwright/test";
import { registerRefund } from "./pos-bank-refund-fixture";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

test("the owner reviews pending QRIS receipts and refunds and sees them clear after the deposit", async ({ page, baseURL }) => {
  const { sale, refund, upload, dialog, button } = await registerRefund(page, baseURL!, "qris");
  const returned = await refund(2);
  const { row } = await upload("QRIS-CLEAR", 79300);
  await page.getByRole("button", { name: "Dana QRIS belum cair" }).click();
  const panel = page.getByRole("region", { name: "Dana QRIS belum cair" });
  for (const value of ["Bank Kemuning", "100.000", "20.000", "80.000", sale.receiptNumber,
    returned.id.slice(-8), "0 hari"]) await expect(panel).toContainText(value);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await button("QRIS massal").click();
  await button("Pilih semua 1 struk").click();
  await dialog.getByRole("checkbox", { name: new RegExp(returned.id.slice(-8), "i") }).check();
  await dialog.getByLabel("Biaya pencairan", { exact: true }).fill("700");
  await dialog.getByRole("checkbox", { name: /Saya sudah memeriksa/ }).check();
  await button("Tinjau pencairan").click();
  await button("Konfirmasi pencairan").click();
  await expect(panel).toContainText("Semua transaksi QRIS sudah dicocokkan.");
  await expect(panel).not.toContainText(sale.receiptNumber);
  await row.getByRole("button", { name: "Lepas pencairan" }).click();
  await dialog.getByLabel("Alasan pelepasan").fill("Periksa penyedia");
  await button("Konfirmasi pelepasan").click();
  await expect(panel.getByRole("listitem")).toHaveCount(2);
});

test("the WIB closing preview shows pending QRIS totals and links to the current reconciliation list", async ({ page, baseURL }) => {
  const { sale, refund } = await registerRefund(page, baseURL!, "qris");
  await refund(2);
  await page.goto("/dashboard/reports/profit-loss");
  await page.getByRole("button", { name: "Tutup buku", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const current = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 7);
  await dialog.getByLabel("Bulan laporan (WIB)").fill(current);
  const panel = dialog.getByRole("region", { name: "Dana QRIS belum cair" });
  await expect(panel).toContainText("80.000");
  await panel.getByText(/Rincian QRIS/).click();
  await expect(panel).toContainText(sale.receiptNumber);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByRole("link", { name: "Periksa pencairan QRIS" }).click();
  await expect(page.getByRole("region", { name: "Dana QRIS belum cair" })).toContainText("Bank Kemuning");
});

test("archived candidate flags stay visible through the QRIS review", async ({ page, baseURL }) => {
  const { refund, upload, dialog, button } = await registerRefund(page, baseURL!, "qris", "en");
  await refund(2);
  const { row, resource } = await upload("QRIS-SNAPSHOT", 79300);
  // The POS API assigns today's date. Simulate only the archive flags on these two reads.
  for (const suffix of ["pos-candidates?*", "pos/preview"]) {
    await page.route("**/" + resource + "/" + suffix, async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const item of [...json.data.receipts, ...(json.data.refunds ?? [])]) item.archived = true;
      await route.fulfill({ response, json });
    });
  }
  await row.getByRole("button", { name: "Link POS receipts" }).click();
  await button("Bulk QRIS").click();
  const marks = dialog.getByText("Archived", { exact: true });
  await expect(marks).toHaveCount(2);
  await button("Select all 1 receipts").click();
  await dialog.getByRole("checkbox", { name: /Refund · #/ }).check();
  await dialog.getByLabel("Settlement fee", { exact: true }).fill("700");
  await dialog.getByRole("checkbox", { name: /I verified/ }).check();
  await button("Review settlement").click();
  await expect(dialog).toContainText("The fee is recorded on the deposit date.");
  await expect(marks).toHaveCount(2);
});
