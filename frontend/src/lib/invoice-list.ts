import { authService } from "./auth";

export interface InvoiceListItem {
  id: string;
  invoiceNumber: string;
  status: string;
  updatedAt?: string;
  issueDate: string;
  dueDate: string;
  total: number;
  currencyCode: string;
  currencyMinorUnit?: number;
  totalPaid: number;
  totalCredited: number;
  remaining: number;
  pendingPosting?: boolean;
  overpaid: number;
  customer?: { id: string; name: string };
}

export const payableStatuses = ["draft", "sent", "partial"];

export async function changeInvoiceStatus(invoice: Pick<InvoiceListItem, "id" | "updatedAt">, status: "sent" | "paid") {
  // Never fall back to an unversioned write if the displayed invoice is incomplete.
  if (!invoice.updatedAt || !Number.isFinite(Date.parse(invoice.updatedAt))) return null;
  return authService.fetchWithAuth(`/invoices/${invoice.id}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status, expectedUpdatedAt: invoice.updatedAt }),
  });
}

export async function isInvoiceVersionConflict(response: Response) {
  if (response.status !== 409) return false;
  const error = await response.json().catch(() => null);
  return (error?.code ?? error?.error?.code) === "INVOICE_VERSION_CONFLICT";
}

export function invoiceListHref(status: string | null, currency: string, searchQuery = "") {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (currency) query.set("currencyCode", currency);
  if (searchQuery) query.set("q", searchQuery);
  const search = query.toString();
  return search ? "/dashboard/invoices?" + search : "/dashboard/invoices";
}

// The business day changes at midnight in Jakarta; due dates are stored as calendar dates.
export function reportJakartaDay(response: Response) {
  const timestamp = Date.parse(response.headers.get("Date") ?? "");
  const now = Number.isFinite(timestamp) ? timestamp : Date.now();
  return Math.floor((now + 7 * 3_600_000) / 86_400_000);
}

export function calendarDaysPastDue(dueDate: string, today: number) {
  const dueDay = Math.floor(Date.parse(dueDate) / 86_400_000);
  return Math.max(0, today - dueDay);
}

export async function getInvoiceList(statuses: string[] = [], signal?: AbortSignal) {
  const query = new URLSearchParams({ pageSize: "100" });
  statuses.forEach((status) => query.append("status", status));
  const invoices: InvoiceListItem[] = [];
  for (let page = 1; ; page++) {
    query.set("page", String(page));
    const response = await authService.fetchWithAuth(`/invoices?${query}`, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Failed to load invoices");
    const { data, meta } = await response.json();
    invoices.push(...data);
    if (!data.length || invoices.length >= meta.total) return invoices;
  }
}
