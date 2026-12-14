import { formatMoney, type MinorAmount } from "@/lib/money";

export interface Purchase {
  id: string;
  orderNumber: string;
  vendorName: string;
  orderDate: string;
  expectedDate: string | null;
  notes: string | null;
  currencyCode: string;
  currencyMinorUnit: number;
  total: MinorAmount;
  status: "draft" | "sent" | "received" | "cancelled";
  partial: boolean;
  legacyReceived: boolean;
  items: {
    id: string;
    description: string;
    qty: number;
    unitPrice: MinorAmount;
    receivedQty: number;
    remainingQty: number;
    product?: { id: string; name: string; unit: string; trackStock: boolean; currentStock: number } | null;
  }[];
}

export interface ReceiptItem {
  id: string;
  description: string;
  qty: number;
  actualQty: number;
  stockDelta: number;
  corrections: {
    id: string; createdAt: string; actorName: string; previousQty: number; actualQty: number;
    reason: string; stockDelta: number;
  }[];
}

export interface PurchaseDetail extends Purchase {
  history: { id: string; createdAt: string; actorName: string; items: ReceiptItem[] }[];
}

export interface OrderAction {
  orderId?: string;
  receiptItemId?: string;
  status?: "sent" | "cancelled";
  label: string;
  body?: object;
}

export type SubmitOrder = (action: OrderAction) => void;

export function orderMoney(order: Purchase, value: MinorAmount) {
  return formatMoney(value, order.currencyCode, order.currencyMinorUnit);
}

export function orderPath(action: OrderAction) {
  if (!action.orderId) return "/purchase-orders";
  const path = "/purchase-orders/" + encodeURIComponent(action.orderId);
  if (action.status) return path;
  if (action.receiptItemId) return path + "/receipts/" + encodeURIComponent(action.receiptItemId) + "/corrections";
  return path + "/receive";
}
