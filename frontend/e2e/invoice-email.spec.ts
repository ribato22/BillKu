import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("owner selects the customer email action and sees sender setup or SMTP receipt", async ({ page }) => {
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: "mail-" + randomUUID() + "@example.test", password: "BillKu-browser-test", businessName: "Pilot email",
  } });
  expect(signup.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pelanggan email", email: "demo@example.test" } });
  const issue = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, issueDate: "2025-01-01", dueDate: "2025-01-04",
    items: [{ description: "Jasa", qty: 1, unitPrice: 100000 }],
  } });
  expect(issue.ok()).toBe(true);
  const { id } = (await issue.json()).data;
  expect((await page.request.patch("/api/v1/invoices/" + id + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
  const requests: string[] = [];
  await page.route("**/api/v1/notifications/**", async route => {
    if (route.request().url().endsWith("send-invoice")) {
      expect(route.request().postDataJSON()).toEqual({ invoiceId: id });
      requests.push("invoice");
      await route.fulfill({ status: 503, json: { code: "SMTP_UNCONFIGURED" } });
    } else {
      expect(route.request().url()).toContain("/send-reminder/" + id);
      requests.push("reminder");
      await route.fulfill({ status: 201, json: { data: { success: true } } });
    }
  });
  await page.goto("/dashboard/invoices/" + id);
  const mail = page.getByRole("region", { name: /email pelanggan|customer email/i });
  await expect(mail).toContainText("demo@example.test");
  expect(requests).toEqual([]);
  await mail.getByRole("button", { name: /faktur pdf via email|email invoice pdf/i }).click();
  await expect(mail.getByRole("alert")).toContainText(/belum dikonfigurasi|not been configured/i);
  await expect(mail.getByRole("link")).toHaveAttribute("href", "/dashboard/settings/email");
  await mail.getByRole("button", { name: /pengingat via email|email overdue reminder/i }).click();
  await expect(mail.getByRole("status")).toContainText(/menerima pesan|accepted the message/i);
  expect(requests).toEqual(["invoice", "reminder"]);
});
