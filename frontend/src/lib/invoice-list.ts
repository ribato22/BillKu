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
