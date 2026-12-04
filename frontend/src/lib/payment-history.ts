import { authService } from "./auth";
import { getBusinessDb, type Payment } from "./db";
import { formatMinor, minorUnits } from "./money";

export type HistoryPayment = {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  date: string;
  method: Payment["paymentMethod"];
  amount: number;
  note?: string | null;
  currencyCode: string;
  currencyMinorUnit?: number;
  gatewayLinkId?: string | null;
  receiptPublicId?: string | null;
  status?: "active" | "cancelled";
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancellationReason?: string | null;
};

type ServerPayment = Omit<HistoryPayment, "invoiceNumber" | "customerName"> & {
  invoice: { invoiceNumber: string; currencyMinorUnit: number; customer?: { name: string } };
};

export const jakartaDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit",
});

export function filteredPaymentTotal(rows: HistoryPayment[], currency: string) {
  const defaultDigits = minorUnits(currency);
  const digits = rows.reduce((max, row) => Math.max(max, row.currencyMinorUnit ?? defaultDigits), defaultDigits);
  const total = rows.reduce((sum, row) => {
    if (row.status === "cancelled") return sum;
    const scale = digits - (row.currencyMinorUnit ?? defaultDigits);
    return sum + BigInt(row.amount) * BigInt(10 ** scale);
  }, BigInt(0));
  const formatter = new Intl.NumberFormat("id-ID", {
    style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  return formatMinor(total.toString(), digits, formatter);
}

function csvField(text: string) {
  // Keep user-entered names and invoice numbers literal when opened in a spreadsheet.
  const safe = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function paymentHistoryCsv(rows: HistoryPayment[], labels: {
  headers: string[]; method: (method: HistoryPayment["method"]) => string; active: string; cancelled: string;
}) {
  const lines = [labels.headers.map(csvField).join(",")];
  for (const row of rows) {
    const digits = row.currencyMinorUnit ?? minorUnits(row.currencyCode);
    const minor = String(row.amount).padStart(digits + 1, "0");
    const amount = digits ? minor.slice(0, -digits) + "." + minor.slice(-digits) : minor;
    const cancelled = row.status === "cancelled";
    const values = [jakartaDay.format(new Date(row.date)), row.invoiceNumber, row.customerName, labels.method(row.method),
      row.currencyCode, amount, cancelled ? labels.cancelled : labels.active, cancelled ? "0" : amount];
    lines.push(values.map(csvField).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export async function readServerHistory(signal: AbortSignal): Promise<HistoryPayment[]> {
  const response = await authService.fetchWithAuth("/payments?includeCancelled=true", { signal });
  if (!response.ok) throw new Error("Payment history unavailable");
  const { data }: { data: ServerPayment[] } = await response.json();
  return data.map(({ invoice, ...row }) => ({
    ...row, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer?.name ?? "",
    currencyMinorUnit: invoice.currencyMinorUnit,
  }));
}

export async function readOfflineHistory(): Promise<HistoryPayment[]> {
  const db = getBusinessDb();
  const [payments, invoices, customers] = await Promise.all([
    db.payments.orderBy("paymentDate").reverse().toArray(), db.invoices.toArray(), db.customers.toArray(),
  ]);
  const invoiceById = new Map(invoices.map(item => [item.id, item]));
  const nameById = new Map(customers.map(item => [item.id, item.name]));
  return payments.map(payment => {
    const invoice = invoiceById.get(payment.invoiceId);
    return {
      id: payment.id!, invoiceId: payment.invoiceId, invoiceNumber: invoice?.invoiceNumber ?? "",
      customerName: invoice ? nameById.get(invoice.customerId) ?? "" : "",
      amount: payment.amount, method: payment.paymentMethod, date: new Date(payment.paymentDate).toISOString(),
      currencyCode: payment.currencyCode ?? invoice?.currencyCode ?? "IDR", currencyMinorUnit: invoice?.currencyMinorUnit,
      note: payment.notes, gatewayLinkId: payment.gatewayLinkId,
    };
  });
}
