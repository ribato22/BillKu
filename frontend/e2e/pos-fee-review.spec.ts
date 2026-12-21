import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { registerRefund } from "./pos-bank-refund-fixture";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

test("review a possible QRIS fee issue without changing the linked deposit", async ({ page, baseURL }) => {
  const { api, sale, refund, upload, book } = await registerRefund(page, baseURL!, "qris");
  const { resource, row } = await upload("QRIS-CHECK", 79300);
  const [entry] = await api("bank-reconciliation");
  const input = { transactionIds: [sale.id], expectedVersion: entry.version, fee: 20700 };
  const { reviewVersion } = await api(resource + "/pos/preview", input);
  await api(resource + "/pos", { ...input, reviewVersion, requestId: randomUUID() });
  await refund(2);
  const before = await book();
  await page.reload();
  await page.getByRole("button", { name: "Periksa biaya QRIS" }).click();
  const panel = page.getByRole("region", { name: "Pemeriksaan biaya QRIS" });
  for (const value of ["QRIS-CHECK", "20.700", "20.000", sale.receiptNumber]) await expect(panel).toContainText(value);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByRole("button", { name: "Lihat mutasi" }).click();
  await expect(row.getByRole("button", { name: "Lepas pencairan" })).toBeVisible();
  expect(page.url()).not.toContain("QRIS-CHECK");
  expect(await api("expenses")).toMatchObject([{ amount: "20700" }]);
  expect((await book()).cash).toEqual(before.cash);
});
