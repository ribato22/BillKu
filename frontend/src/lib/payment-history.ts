import { authService } from "./auth";
import { getBusinessDb, type Payment } from "./db";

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
