import { expect, test } from "@playwright/test";
import { registerRefund } from "./pos-bank-refund-fixture";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

test("an existing POS refund matches an outgoing transfer once after a lost reply and can be unlinked", async ({ page, baseURL }) => {
  const { api, sale, refund, upload, book, stock, dialog, button } = await registerRefund(page, baseURL!, "transfer");
  const returned = await refund(2);
  const { row, resource } = await upload("RET-KASIR", -20000);
  const choose = row.getByRole("button", { name: "Cocokkan catatan" });
  await row.getByRole("button", { name: "Catat pengeluaran" }).click();
  await button("Tinjau pengeluaran").click();
  await expect(dialog).toContainText("Ada catatan");
  await expect(button("Simpan dan cocokkan")).toHaveCount(0);
  await button("Pilih catatan").click();
  await dialog.getByRole("searchbox", { name: "Cari catatan" }).fill(sale.receiptNumber);
  const option = dialog.getByRole("radio", { name: new RegExp("Refund kasir.*" + sale.receiptNumber) });
  await option.check();
  await expect(dialog.getByRole("status")).toContainText(/20\.000/);
  await expect(button("Tautkan catatan")).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.route("**/" + resource + "/record", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ kind: "posRefund", id: returned.id });
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("Tautkan catatan").click();
  const check = page.getByRole("button", { name: "Periksa hasil", exact: true });
  await check.click();
  await expect(check).toHaveCount(0);
  await expect(row).toContainText("Refund kasir · " + sale.receiptNumber);
  await expect(row.getByRole("button", { name: "Catat pengeluaran" })).toHaveCount(0);
  const matched = await book();
  expect(matched).toMatchObject({ cash: 80000, difference: 0, accounts: [{
    book: { balance: 80000 }, statement: { unmatched: 0 },
  }] });
  expect(matched.accounts[0].book.entries).toContainEqual(expect.objectContaining({
    kind: "posRefund", amount: -20000, linked: true, correctable: false,
  }));
  await row.getByRole("button", { name: "Lepas tautan catatan" }).click();
  const unlink = button("Lepas tautan");
  await expect(unlink).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill("Periksa kembali nomor struk");
  await unlink.click();
  await expect(choose).toBeVisible();
  expect(await book()).toMatchObject({ accounts: [{ book: { balance: 80000 }, statement: { unmatched: 1 } }] });
  await choose.click();
  await option.check();
  await button("Tautkan catatan").click();
  await expect(row).toContainText("Refund kasir · " + sale.receiptNumber);
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog).toContainText("Periksa kembali nomor struk");
  await expect(dialog).toContainText(sale.receiptNumber);
  expect(await api("expenses")).toEqual([]);
  expect(await stock()).toBe(22);
});

test("an English mobile owner cannot link a stale refund after its cancellation", async ({ page, baseURL }) => {
  const { api, sale, refund, adjust, upload, book, dialog, button } = await registerRefund(page, baseURL!, "transfer", "en");
  const returned = await refund(2);
  const { row } = await upload("REFUND-VOID", -20000);
  await row.getByRole("button", { name: "Match record" }).click();
  await dialog.getByRole("radio", { name: new RegExp("POS refund.*" + sale.receiptNumber) }).check();
  await adjust({ mode: "cancelReturn", returnId: returned.id });
  await button("Link record").click();
  await expect(dialog.getByRole("alert")).toContainText("record changed");
  expect(await api("expenses")).toEqual([]);
  expect(await book()).toMatchObject({ accounts: [{ book: { balance: 100000 }, statement: { unmatched: 1 } }] });
});
