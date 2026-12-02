import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-browser-test-only";

async function submitRegistration(page: Page, email: string, businessName: string) {
  await page.locator("#businessName").fill(businessName);
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.locator("#confirmPassword").fill(password);
  await page.locator("button[type=submit]").click();
}

test("a browser registration creates an account that can sign in independently", async ({ page, browser, baseURL }) => {
  const email = `billku-${randomUUID()}@example.com`;
  const businessName = "BillKu Registration Test";

  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/");
  const signup = page.getByRole("navigation").getByRole("link", { name: /daftar|sign up/i });
  await expect(signup).toBeInViewport();
  await expect(signup.getByRole("button")).toHaveCount(0);
  await signup.click();
  await expect(page).toHaveURL(/\/register$/);
  await submitRegistration(page, email, businessName);
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByText(new RegExp(businessName + " · (Pemilik|Owner)", "i"))).toBeVisible();

  const freshSession = await browser.newContext({ baseURL, serviceWorkers: "block" });
  try {
    const login = await freshSession.newPage();
    await login.goto("/");
    await login.getByRole("navigation").getByRole("link", { name: /masuk|sign in/i }).click();
    await login.locator("#email").fill(email);
    await login.locator("#password").fill(password);
    await login.locator("button[type=submit]").click();
    await expect(login).toHaveURL(/\/dashboard$/);
    await expect(login.getByText(businessName, { exact: true })).toBeVisible();

    await login.reload();
    await expect(login).toHaveURL(/\/dashboard$/);
    await expect(login.getByText(businessName, { exact: true })).toBeVisible();
  } finally {
    await freshSession.close();
  }
});

test("a duplicate email shows a registration error and leaves the form open", async ({ page, request }) => {
  const email = `billku-${randomUUID()}@example.com`;
  const existing = await request.post("/api/v1/auth/register", {
    data: { email, password, businessName: "Existing Business" },
  });
  expect(existing.ok()).toBe(true);

  await page.goto("/register");
  await submitRegistration(page, email, "Duplicate Business");
  await expect(page.getByText(/Gagal mendaftar|Registration failed/)).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);
  await expect(page.locator("button[type=submit]")).toBeEnabled();
});
