import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-browser-test-only";

for (const locale of ["id", "en"]) {
  test(`the homepage offers registration on this installation and the self-hosting guide in ${locale}`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL! }]);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto("/");
    const main = page.getByRole("main");
    const install = main.getByRole("link", { name: /pasang di server sendiri|install on your own server/i });
    const signup = main.getByRole("link", { name: /daftarkan usaha di sini|register your business here/i });
    await expect(install).toBeInViewport();
    await expect(signup).toBeInViewport();
    await expect(install).toHaveAttribute("href", "https://github.com/ribato22/BillKu#quick-start");
    await expect(install).toHaveAccessibleDescription(/Docker Compose/);
    await expect(signup).toHaveAttribute("href", "/register");
    await expect(signup).toHaveAccessibleDescription(/server ini|this server/i);
    await expect(page.getByRole("navigation").getByRole("link", { name: /daftar|sign up/i })).toHaveAttribute("href", "/register");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const example = main.getByRole("figure");
    const settled = example.getByRole("button", { name: /lunas|paid in full/i });
    const balance = example.locator('[aria-live="polite"]');
    const receipt = example.locator("[data-receipt-amount]");
    await expect(balance).toContainText(/750[.,]000/);
    await expect(receipt).toContainText(/500[.,]000/);
    await settled.click();
    await expect(settled).toHaveAttribute("aria-pressed", "true");
    await expect(balance).toContainText(/Rp\s*0\b/);
    await expect(receipt).toContainText(/750[.,]000/);
    await example.getByRole("button", { name: /cicilan|installment/i }).click();
    await expect(balance).toContainText(/750[.,]000/);
    await expect(receipt).toContainText(/500[.,]000/);
    await signup.click();
    await expect(page).toHaveURL(baseURL + "/register");
    await expect(page.getByText(/server tempat Anda mendaftar|server where you sign up/i)).toBeVisible();
  });
}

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
  await expect(page.getByRole("link", { name: /buat faktur pertama|create your first invoice/i })).toBeVisible();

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
