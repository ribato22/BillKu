import { authService } from "./auth";

export interface InvoiceListItem {
  id: string;
  invoiceNumber: string;
  status: string;
  issueDate: string;
  dueDate: string;
  total: number;
  currencyCode: string;
  currencyMinorUnit?: number;
  totalPaid: number;
  totalCredited: number;
  remaining: number;
  overpaid: number;
  customer?: { id: string; name: string };
}

export const payableStatuses = ["draft", "sent", "partial"];

export function invoiceListHref(status: string | null, currency: string, searchQuery = "") {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (currency) query.set("currencyCode", currency);
  if (searchQuery) query.set("q", searchQuery);
  const search = query.toString();
  return search ? "/dashboard/invoices?" + search : "/dashboard/invoices";
}

// Receivables are aged by UTC calendar date, using the server clock when available.
export function reportUtcDay(response: Response) {
  const timestamp = Date.parse(response.headers.get("Date") ?? "");
  return Math.floor((Number.isFinite(timestamp) ? timestamp : Date.now()) / 86_400_000);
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
    const response = await authService.fetchWithAuth(`/invoices?${query}`, { signal });
    if (!response.ok) throw new Error("Failed to load invoices");
    const { data, meta } = await response.json();
    invoices.push(...data);
    if (!data.length || invoices.length >= meta.total) return invoices;
  }
}
