import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a merchant can save, rotate or omit Midtrans credentials without retrieving either secret", async ({ page }) => {
  const account = await page.request.post("/api/v1/auth/register", {
    data: {
      email: `gateway-${randomUUID()}@example.test`,
      password: "BillKu-browser-test",
      businessName: "Gateway Settings Test",
    },
  });
  expect(account.ok()).toBe(true);
  await page.goto("/dashboard/settings/payment-gateway");
  await page.getByRole("button", { name: /Midtrans/i }).click();
  const key = page.getByLabel("Server Key", { exact: true });
  const signature = page.getByLabel("Signature Secret Key", { exact: true });
  const save = page.getByRole("button", { name: /simpan konfigurasi|save configuration/i });
  await key.fill("fixture-only-not-a-midtrans-key");
  await expect(signature).toHaveAttribute("type", "password");
  await signature.fill("fixture-signature-only");
  const created = page.waitForResponse(res => res.url().endsWith("/payment-gateway/config") && res.request().method() === "POST");
  await save.click();
  const response = await created;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ signatureSecretKey: "fixture-signature-only" });
  const config = await response.json();
  expect(config).toMatchObject({ provider: "MIDTRANS", isSandbox: true });
  expect(config).not.toHaveProperty("serverKey");
  expect(config).not.toHaveProperty("signatureSecretKey");
  await expect(key).toHaveValue("");
  await expect(signature).toHaveValue("");
  const list = page.waitForResponse(res => res.url().endsWith("/payment-gateway/config") && res.request().method() === "GET");
  await page.reload();
  const [saved] = await (await list).json();
  expect(saved).not.toHaveProperty("serverKey");
  expect(saved).not.toHaveProperty("signatureSecretKey");
  await expect(key).toHaveValue("");
  await expect(signature).toHaveValue("");
  await page.getByLabel("Client Key", { exact: true }).fill("fixture-client-id");
  const patched = page.waitForResponse(res => res.url().endsWith(`/payment-gateway/config/${config.id}`) && res.request().method() === "PATCH");
  await save.click();
  const updated = await patched;
  expect(updated.ok()).toBe(true);
  expect(updated.request().postDataJSON()).not.toHaveProperty("serverKey");
  expect(updated.request().postDataJSON()).not.toHaveProperty("signatureSecretKey");
  const edited = await updated.json();
  expect(edited).toMatchObject({ clientKey: "fixture-client-id" });
  expect(edited).not.toHaveProperty("serverKey");
  expect(edited).not.toHaveProperty("signatureSecretKey");

  await signature.fill("rotated-fixture-signature");
  const rotating = page.waitForResponse(res => res.url().endsWith(`/payment-gateway/config/${config.id}`) && res.request().method() === "PATCH");
  await save.click();
  const rotated = await rotating;
  expect(rotated.ok()).toBe(true);
  expect(rotated.request().postDataJSON()).toMatchObject({ signatureSecretKey: "rotated-fixture-signature" });
  expect(rotated.request().postDataJSON()).not.toHaveProperty("serverKey");
  expect(await rotated.json()).not.toHaveProperty("signatureSecretKey");
  await expect(signature).toHaveValue("");
  page.once("dialog", dialog => dialog.accept());
  const deleted = page.waitForResponse(res => res.url().endsWith(`/payment-gateway/config/${config.id}`) && res.request().method() === "DELETE");
  await page.getByRole("button", { name: /hapus gateway|delete gateway/i }).click();
  expect((await deleted).ok()).toBe(true);
  await page.getByRole("button", { name: /Midtrans/i }).click();
  await key.fill("legacy-fixture-only");
  const legacy = page.waitForResponse(res => res.url().endsWith("/payment-gateway/config") && res.request().method() === "POST");
  await save.click();
  const legacyResponse = await legacy;
  expect(legacyResponse.ok()).toBe(true);
  expect(legacyResponse.request().postDataJSON()).not.toHaveProperty("signatureSecretKey");
  await expect(signature).toHaveValue("");
});
