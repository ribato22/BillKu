import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { registerRefund } from "./pos-bank-refund-fixture";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

test("regular QRIS stops a refund disguised as a fee and moves the receipt to bulk review", async ({ page, baseURL }) => {
  const { sale, refund, upload, dialog, button, api } = await registerRefund(page, baseURL!, "qris");
  const returned = await refund(2);
  const { row } = await upload("QRIS-GUARD", 79300);
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  const receipt = dialog.getByRole("checkbox", { name: new RegExp(sale.receiptNumber) });
  await receipt.check();
  const fee = dialog.getByLabel("Biaya pencairan", { exact: true });
  await fee.fill("20700");
  const preview = button("Tinjau pencairan");
  await expect(preview).toBeDisabled();
  await button("Periksa refund QRIS").click();
  await expect(button("QRIS massal")).toHaveAttribute("aria-pressed", "true");
  await expect(fee).toHaveValue("20700");
  await expect(dialog.getByRole("checkbox", { name: new RegExp(returned.id.slice(-8), "i") })).toBeVisible();
  await expect(receipt.last()).toBeChecked();
  await dialog.getByRole("checkbox", { name: new RegExp(returned.id.slice(-8), "i") }).check();
  await expect(fee).toHaveValue("");
  await fee.fill("700");
  await dialog.getByRole("checkbox", { name: /Saya sudah memeriksa/ }).check();
  await preview.click();
  await expect(dialog.locator("dl")).toContainText("20.000");
  await button("Konfirmasi pencairan").click();
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  expect(await api("expenses")).toMatchObject([{ amount: "700" }]);
});

test("a mixed payout requires an explicit fee check which expires when the selection changes", async ({ page, baseURL }) => {
  const { sale, refund, upload, dialog, button, api } = await registerRefund(page, baseURL!, "qris", "en");
  await refund(2);
  const shift = await api("pos/sessions/active");
  const card = await api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), paymentMethod: "debit_card", items: [{ productName: "Kopi", unitPrice: 50000 }],
  });
  const { row } = await upload("QRIS-MIXED", 149300);
  await row.getByRole("button", { name: "Link POS receipts" }).click();
  const cardBox = dialog.getByRole("checkbox", { name: new RegExp(card.receiptNumber) });
  await cardBox.check();
  await dialog.getByRole("checkbox", { name: new RegExp(sale.receiptNumber) }).check();
  await dialog.getByLabel("Settlement fee", { exact: true }).fill("700");
  const preview = button("Review settlement");
  const consent = dialog.getByRole("checkbox", { name: /I verified/ });
  await expect(preview).toBeDisabled();
  await consent.check();
  await expect(preview).toBeEnabled();
  await cardBox.uncheck();
  await cardBox.check();
  await expect(consent).not.toBeChecked();
  await consent.check();
  await preview.click();
  await button("Confirm settlement").click();
  await expect(row.getByRole("button", { name: "Unlink settlement" })).toBeVisible();
  expect(await api("expenses")).toMatchObject([{ amount: "700" }]);
});

test("bulk QRIS separates two refunds from the fee, checks a lost confirmation and releases the refunds", async ({ page, baseURL }) => {
  const { api, refund, upload, book, stock, dialog, button } = await registerRefund(page, baseURL!, "qris");
  const first = await refund(1);
  const second = await refund(1);
  const { row, resource } = await upload("QRIS-REF", 79300);
  const link = row.getByRole("button", { name: "Tautkan struk kasir" });
  await link.click();
  await button("QRIS massal").click();
  await button("Pilih semua 1 struk").click();
  const preview = button("Tinjau pencairan");
  const fee = dialog.getByLabel("Biaya pencairan", { exact: true });
  await expect(button("Gunakan selisih sebagai biaya")).toHaveCount(0);
  const pick = (id: string) => dialog.getByRole("checkbox", { name: new RegExp(id.slice(-8), "i") });
  await expect(pick(first.id)).not.toBeChecked();
  await expect(pick(second.id)).not.toBeChecked();
  await pick(first.id).check();
  await pick(second.id).check();
  await expect(preview).toBeDisabled();
  await fee.fill("700");
  await expect(preview).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /Saya sudah memeriksa/ }).check();
  await preview.click();
  const confirm = button("Konfirmasi pencairan");
  await expect(confirm).toBeInViewport({ ratio: 1 });
  for (const value of ["100.000", "20.000", "700", "79.300"]) await expect(dialog.locator("dl")).toContainText(value);
  for (const refund of [first, second]) await expect(dialog).toContainText(new RegExp(refund.id.slice(-8), "i"));
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

  const path = "**/" + resource + "/pos";
  let saved: unknown;
  await page.route(path, async route => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ qrisBatch: true, fee: 700, reviewedRefunds: true });
    expect(body.refundIds.sort()).toEqual([first.id, second.id].sort());
    saved = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  const check = page.getByRole("button", { name: "Periksa pencairan", exact: true });
  await expect(check).toBeVisible();
  await page.reload();
  const status = page.waitForRequest(path + "/status");
  await check.click();
  expect((await status).postDataJSON()).toEqual(saved);
  const unlink = row.getByRole("button", { name: "Lepas pencairan" });
  await expect(unlink).toBeVisible();
  expect(await api("expenses")).toMatchObject([{ amount: "700" }]);
  const matched = await book();
  expect(matched).toMatchObject({ cash: 79300, difference: 0, accounts: [{
    book: { balance: 79300 }, statement: { balance: 79300, unmatched: 0 },
  }] });
  const postings = matched.accounts[0].book.entries;
  expect(postings).toHaveLength(4);
  for (const posting of postings) expect(posting).toMatchObject({ linked: true, correctable: false });
  expect(await stock()).toBe(22);
  await unlink.click();
  await expect(dialog.locator("dl")).toContainText("20.000");
  await dialog.getByLabel("Alasan pelepasan").fill("Periksa bukti penyedia");
  await button("Konfirmasi pelepasan").click();
  await expect(link).toBeVisible();
  expect(await book()).toMatchObject({ cash: 80000, difference: 0, accounts: [{
    book: { balance: 80000 }, statement: { unmatched: 1 },
  }] });
  expect(await api("expenses")).toEqual([]);
  expect(await stock()).toBe(22);
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  for (const item of await dialog.getByRole("listitem").all()) {
    await expect(item).toContainText("20.000");
    await expect(item).toContainText(new RegExp(first.id.slice(-8), "i"));
    await expect(item).toContainText(new RegExp(second.id.slice(-8), "i"));
  }
  await button("Tutup").click();
  await link.click();
  await button("QRIS massal").click();
  await expect(pick(first.id)).toBeVisible();
  await expect(pick(second.id)).toBeVisible();
});

test("changing the filter or settlement mode clears refund selections and fee confirmation", async ({ page, baseURL }) => {
  const { sale, refund, upload, dialog, button } = await registerRefund(page, baseURL!, "qris");
  const returned = await refund(2);
  const { row } = await upload("QRIS-FILTER", 79300);
  await row.getByRole("button", { name: "Tautkan struk kasir" }).click();
  await button("QRIS massal").click();
  const search = dialog.getByRole("searchbox", { name: "Cari nomor struk" });
  const fee = dialog.getByLabel("Biaya pencairan", { exact: true });
  const item = dialog.getByRole("checkbox", { name: new RegExp(returned.id.slice(-8), "i") });
  const consent = dialog.getByRole("checkbox", { name: /Saya sudah memeriksa/ });
  const preview = button("Tinjau pencairan");
  async function select() {
    await expect(item).not.toBeChecked();
    await expect(fee).toHaveValue("");
    await button("Pilih semua 1 struk").click();
    await item.check();
    await fee.fill("700");
    await expect(consent).not.toBeChecked();
    await expect(preview).toBeDisabled();
    await consent.check();
    await expect(preview).toBeEnabled();
  }
  await search.fill(sale.receiptNumber);
  await select();
  // Trailing space clears the selection without changing the trimmed request URL.
  await search.fill(sale.receiptNumber + " ");
  await select();
  await button("Reguler").click();
  await expect(item).toHaveCount(0);
  await expect(preview).toBeDisabled();
  await button("QRIS massal").click();
  await select();
});

test("a debit-linked refund is unavailable in a QRIS batch, and a separate fee still matches", async ({ page, baseURL }) => {
  const { refund, upload, dialog, button, book } = await registerRefund(page, baseURL!, "qris", "en");
  const returned = await refund(2);
  const debit = await upload("QRIS-DEBIT", -20000);
  await debit.row.getByRole("button", { name: "Match record" }).click();
  await dialog.getByRole("radio", { name: /POS refund/ }).check();
  await button("Link record").click();
  await expect(debit.row).toContainText("POS refund");
  const incoming = await upload("QRIS-NET", 99300);
  await incoming.row.getByRole("button", { name: "Link POS receipts" }).click();
  await button("Bulk QRIS").click();
  await button("Select all 1 receipts").click();
  await expect(dialog).not.toContainText(new RegExp(returned.id.slice(-8), "i"));
  await dialog.getByLabel("Settlement fee", { exact: true }).fill("700");
  await button("Review settlement").click();
  await expect(dialog.locator("dl")).not.toContainText("20,000");
  await button("Confirm settlement").click();
  await expect(incoming.row.getByRole("button", { name: "Unlink settlement" })).toBeVisible();
  expect(await book()).toMatchObject({ cash: 79300, difference: 0, accounts: [{
    book: { balance: 79300 }, statement: { balance: 79300, unmatched: 0 },
  }] });
});
