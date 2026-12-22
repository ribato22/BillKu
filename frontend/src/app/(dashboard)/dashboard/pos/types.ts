import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";

export interface Product {
  id: string;
  name: string;
  barcode: string | null;
  price: MinorAmount;
  unit: string | null;
  currentStock: number;
  trackStock: boolean;
  lowStockAlert: number | null;
}

export type CartLine = { product: Product; qty: number };

type Currency = { currencyCode: string | null; currencyMinorUnit: number | null };
export interface Sale extends Currency {
  id: string;
  sessionId: string;
  createdAt: string;
  voidedAt?: string | null;
  correctedAt?: string | null;
  hasReturns?: boolean;
  refundedTotal?: MinorAmount;
  taxPercent?: number | null;
  receiptNumber: string;
  customerName: string | null;
  paymentMethod: string;
  cashAccountId: string | null;
  subtotal: MinorAmount;
  discount: MinorAmount;
  taxAmount: MinorAmount;
  total: MinorAmount;
  cashReceived: MinorAmount | null;
  changeAmount: MinorAmount | null;
  items: {
    id: string; productId: string | null; productName: string; qty: number;
    unitPrice: MinorAmount; discount: MinorAmount; amount: MinorAmount;
  }[];
}

export const handoverSources = ["payment", "supplierPayment", "supplierRefund", "saleRefund", "balanceRefund", "pos", "posRefund", "cashCount"] as const;
export type HandoverEntry = {
  kind: "in" | "out" | "expense"; amount: MinorAmount; date: string; interDrawer?: boolean;
  source?: typeof handoverSources[number];
};

export interface Shift extends Currency {
  id: string;
  cashierId: string;
  cashierName: string;
  openedAt: string;
  closedAt: string | null;
  previousSessionId: string | null;
  previousCash: MinorAmount | null;
  openingCount?: { id: string; countedAt: string; amount: MinorAmount };
  handoverEntries?: HandoverEntry[];
  expectedOpeningCash?: MinorAmount | null;
  openingDifference: MinorAmount | null;
  openingReason: string | null;
  closingReason: string | null;
  needsReview: boolean;
  review?: { at: string; actorName: string; reason: string } | null;
  openingCash: MinorAmount;
  closingCash: MinorAmount | null;
  totalSales: MinorAmount;
  totalTx: number;
  voidCount: number;
  refundCash: MinorAmount;
  drawerAccountId: string | null;
  cashIn: MinorAmount;
  cashOut: MinorAmount;
  cashDeposit: MinorAmount;
  cashExpense: MinorAmount;
  shiftVersion: string;
  cashSales: MinorAmount;
  byMethod: Record<string, MinorAmount>;
  expectedCash: MinorAmount;
  difference: MinorAmount | null;
}

export interface ActiveShift extends Shift {
  transactions: Sale[];
}

export type Register = ActiveShift & { currencyCode: string; currencyMinorUnit: number };
export type Translate = (id: string, en: string) => string;

export function money(currency: Currency, value: MinorAmount) {
  if (!currency.currencyCode || currency.currencyMinorUnit == null) return "—";
  return formatMoney(value, currency.currencyCode, currency.currencyMinorUnit);
}

export function minor(text: string, digits: number) {
  return toMinorUnits(text.trim().replace(",", "."), digits);
}

export function shiftTime(value: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(value)) + " WIB";
}

export function methodLabel(key: string, t: Translate) {
  const labels: Record<string, string> = {
    cash: t("Tunai", "Cash"), transfer: t("Transfer", "Bank transfer"), qris: "QRIS",
    debit_card: t("Kartu debit", "Debit card"), credit_card: t("Kartu kredit", "Credit card"),
    ewallet: t("Dompet digital", "E-wallet"),
  };
  return labels[key] || key;
}
