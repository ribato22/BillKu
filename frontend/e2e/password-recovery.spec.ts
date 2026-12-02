import { expect, test } from "@playwright/test";

const statusUrl = "**/api/v1/auth/password-recovery/status";

test("a disabled installation explains email recovery before asking for an address", async ({ page }) => {
  let submissions = 0;
  await page.route(statusUrl, route => route.fulfill({ json: { data: { available: false } } }));
  await page.route("**/api/v1/auth/forgot-password", route => {
    submissions++;
    return route.abort();
  });
  await page.goto("/login");
  await page.getByRole("link", { name: /lupa password|forgot password/i }).click();
  await expect(page.getByRole("status").filter({ hasText: /belum aktif|unavailable/i })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: /login|sign in/i }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(submissions).toBe(0);
});

test("an unavailable status check can be retried before displaying the form", async ({ page }) => {
  let available = false;
  await page.route(statusUrl, route => available
    ? route.fulfill({ json: { data: { available: true } } })
    : route.fulfill({ status: 503 }));
  await page.goto("/forgot-password");
  const retry = page.getByRole("button", { name: /coba lagi|try again/i });
  await expect(retry).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
  available = true;
  await retry.click();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
});

test("a customer can request a recovery email and use its link to set a password", async ({ page }) => {
  const email = "owner@example.com";
  const token = "test-mailbox-link";
  const newPassword = "BillKu-recovery-test";

  await page.route(statusUrl, route => route.fulfill({ json: { data: { available: true } } }));
  await page.route("**/api/v1/auth/forgot-password", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ email });
    await route.fulfill({ json: { data: { message: "Request received" } } });
  });
  await page.goto("/forgot-password");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Email", { exact: true }).press("Enter");
  await expect(page.getByRole("status").filter({ hasText: email })).toBeVisible();

  await page.route("**/api/v1/auth/reset-password", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ token, newPassword });
    await route.fulfill({ json: { data: { message: "Password updated" } } });
  });
  await page.goto(`/reset-password#token=${token}`);
  await page.locator("#newPassword").fill(newPassword);
  await page.locator("#confirmPassword").fill(newPassword);
  await page.locator("#confirmPassword").press("Enter");
  await expect(page.getByRole("status").filter({ hasText: /password|kata sandi/i })).toBeVisible();
  await expect(page).toHaveURL(/\/reset-password$/);
  await page.getByRole("link", { name: /ke halaman login|go to sign in/i }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("a temporary service failure leaves the email available for retry", async ({ page }) => {
  await page.route(statusUrl, route => route.fulfill({ json: { data: { available: true } } }));
  await page.route("**/api/v1/auth/forgot-password", route => route.fulfill({ status: 503 }));
  await page.goto("/forgot-password");
  await page.getByLabel("Email", { exact: true }).fill("owner@example.com");
  await page.getByLabel("Email", { exact: true }).press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: /coba lagi|try again/i })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue("owner@example.com");
});

test("a service disabled after opening the form stops the request flow", async ({ page }) => {
  await page.route(statusUrl, route => route.fulfill({ json: { data: { available: true } } }));
  await page.route("**/api/v1/auth/forgot-password", route =>
    route.fulfill({ status: 503, json: { code: "RECOVERY_UNAVAILABLE" } }));
  await page.goto("/forgot-password");
  await page.getByLabel("Email", { exact: true }).fill("owner@example.com");
  await page.getByLabel("Email", { exact: true }).press("Enter");
  await expect(page.getByRole("status").filter({ hasText: /belum aktif|unavailable/i })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
});

test("an expired link can be replaced with a fresh email link in the same tab", async ({ page }) => {
  await page.route("**/api/v1/auth/reset-password", route => route.fulfill({ status: 401 }));
  await page.goto("/reset-password#token=previous-email-link");
  await page.locator("#newPassword").fill("BillKu-recovery-test");
  await page.locator("#confirmPassword").fill("BillKu-recovery-test");
  await page.locator("#confirmPassword").press("Enter");
  await expect(page.getByRole("link", { name: /minta link baru|request new link/i })).toBeVisible();
  await expect(page).toHaveURL(/\/reset-password$/);
  await page.goto("/reset-password#token=fresh-email-link");
  await expect(page.locator("#newPassword")).toBeVisible();
});
