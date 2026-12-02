import { expect, test } from "@playwright/test";

test("password controls and validation work by keyboard on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/register");
  await page.locator("#businessName").fill("Usaha Contoh");
  await page.locator("#email").fill("example@example.test");
  await page.locator("#password").fill("sample-password");
  await page.locator("#confirmPassword").fill("different-password");
  await page.getByRole("button", { name: /tampilkan kata sandi|show password/i }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#password")).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: /sembunyikan kata sandi|hide password/i }).press("Enter");
  await expect(page.locator("#password")).toHaveAttribute("type", "password");
  await page.locator("button[type=submit]").click();
  const confirmation = page.locator("#confirmPassword");
  await expect(confirmation).toBeFocused();
  await expect(confirmation).toHaveAttribute("aria-invalid", "true");
  await expect(confirmation).toHaveAccessibleDescription(/tidak sama|do not match/i);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.route("**/api/v1/auth/login", route => route.fulfill({
    status: 401, json: { message: "Invalid credentials" },
  }));
  await page.goto("/login");
  await page.locator("#email").fill("example@example.test");
  await page.locator("#password").fill("example-password");
  await page.locator("#password").press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: /email|password|kata sandi/i })).toBeVisible();
  await expect(page.locator("#email")).toHaveValue("example@example.test");
});
