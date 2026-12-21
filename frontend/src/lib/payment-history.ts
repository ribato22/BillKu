import { authService } from "./auth";
import { getBusinessDb, type Payment } from "./db";
import { formatMoney, minorUnits, reportUnits } from "./money";
import { jakartaDay } from "./jakarta-date";
export { jakartaDay } from "./jakarta-date";

export type HistoryPayment = {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  date: string;
  method: Payment["paymentMethod"];
  cashAccountId?: string | null;
  amount: number;
  note?: string | null;
  currencyCode: string;
  currencyMinorUnit?: number;
  gatewayLinkId?: string | null;
  fromCustomerBalance?: boolean;
  canCancel?: boolean;
  canCorrect?: boolean;
  correctedTo?: { invoiceNumber: string; receiptNumber: string };
  receiptPublicId?: string | null;
  status?: "active" | "cancelled";
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancellationReason?: string | null;
};

type ServerPayment = Omit<HistoryPayment, "invoiceNumber" | "customerName"> & {
  invoice: { invoiceNumber: string; currencyMinorUnit: number; customer?: { name: string } };
};

export function summarizePayments(rows: HistoryPayment[], currency: string) {
  const defaultDigits = minorUnits(currency);
  const digits = rows.reduce((max, row) => Math.max(max, row.currencyMinorUnit ?? defaultDigits), defaultDigits);
  // Applying an overpayment moves funds already counted on the original payment.
  const active = rows.filter(row => row.status !== "cancelled" && !row.fromCustomerBalance);
  const total = active.reduce((sum, row) =>
    sum + reportUnits(row.amount, row.currencyMinorUnit ?? defaultDigits, digits), BigInt(0));
  const count = active.length;
  const average = count ? (total + BigInt(Math.floor(count / 2))) / BigInt(count) : null;
  return {
    count, total: formatMoney(total.toString(), currency, digits),
    average: average === null ? null : formatMoney(average.toString(), currency, digits),
  };
}

function csvField(text: string) {
  // Keep user-entered names and invoice numbers literal when opened in a spreadsheet.
  const safe = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function paymentHistoryCsv(rows: HistoryPayment[], labels: {
  headers: string[]; method: (row: HistoryPayment) => string; active: string; cancelled: string;
}) {
  const lines = [labels.headers.map(csvField).join(",")];
  for (const row of rows) {
    const digits = row.currencyMinorUnit ?? minorUnits(row.currencyCode);
    const minor = String(row.amount).padStart(digits + 1, "0");
    const amount = digits ? minor.slice(0, -digits) + "." + minor.slice(-digits) : minor;
    const cancelled = row.status === "cancelled";
    const values = [jakartaDay.format(new Date(row.date)), row.invoiceNumber, row.customerName, labels.method(row),
      row.currencyCode, amount, cancelled ? labels.cancelled : labels.active, cancelled || row.fromCustomerBalance ? "0" : amount];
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
      fromCustomerBalance: payment.fromCustomerBalance, canCancel: payment.canCancel,
    };
  });
}
