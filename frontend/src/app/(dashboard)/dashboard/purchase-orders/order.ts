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
  paymentTerms: "cash" | "credit";
  dueDate: string | null;
  receivedAmount: MinorAmount;
  paidAmount: MinorAmount;
  legacyPaymentAmount?: MinorAmount;
  netPaidAmount: MinorAmount;
  pendingRefundAmount: MinorAmount;
  pendingReplacementQty: number;
  remainingAmount: MinorAmount;
  overdue: boolean;
  hasLegacyReceipts: boolean;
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
    product?: {
      id: string; name: string; unit: string; trackStock: boolean; currentStock: number;
      stockValue: MinorAmount | null; unitCost: MinorAmount | null; unitCostCurrencyCode: string | null;
    } | null;
  }[];
}

export interface ReceiptItem {
  id: string;
  itemId: string;
  description: string;
  qty: number;
  actualQty: number;
  stockDelta: number;
  returnedQty: number;
  returnableQty: number;
  returnVersion: string;
  corrections: {
    id: string; createdAt: string; actorName: string; previousQty: number; actualQty: number;
    reason: string; stockDelta: number;
  }[];
}

interface PaymentEntry {
  id: string;
  cashAccountId: string | null;
  amount: MinorAmount;
  date: string;
  note: string | null;
  actorName: string;
}

export interface Installment extends PaymentEntry {
  kind: "installment";
  actualAmount: MinorAmount;
  revision: number;
  lastChangeDate: string;
}

type SupplierEntry = Installment | (PaymentEntry & { kind: "cash" | "correction" | "supplier_refund" | "supplier_refund_correction" }) | (PaymentEntry & {
  kind: "installment_correction" | "installment_cancellation";
  correctsPaymentId: string;
  previousAmount: MinorAmount;
  actualAmount: MinorAmount;
  revision: number;
});

export interface SupplierSettlement {
  id: string;
  cashAccountId: string | null;
  cancelled: boolean;
  corrections: {
    id: string; previousAmount: MinorAmount; actualAmount: MinorAmount;
    previousQty: number; actualQty: number; reason: string; date: string; actorName: string;
  }[];
  qty: number;
  amount: MinorAmount;
  date: string;
  refundMethod: string | null;
  actorName: string;
  returnedQty: number;
  returnableQty: number;
  returnVersion: string;
}

export interface SupplierReturn {
  id: string;
  receiptItemId: string;
  itemId: string;
  description: string;
  qty: number;
  mode: "refund" | "replacement";
  total: MinorAmount;
  creditAmount: MinorAmount;
  refundAmount: MinorAmount;
  sourceSettlementId: string | null;
  correctionVersion: string;
  maxCorrectableQty: number;
  tracksStock: boolean;
  activeSettlement: boolean;
  correction: {
    previousQty: number; actualQty: number; previousTotal: MinorAmount; previousCreditAmount: MinorAmount;
    previousRefundAmount: MinorAmount; replacementId: string | null; reason: string; createdAt: string; actorName: string;
  } | null;
  remainingRefundAmount: MinorAmount;
  remainingReplacementQty: number;
  settlementVersion: string;
  minimumSettlementDate: string;
  settlements: SupplierSettlement[];
  createdAt: string;
  reason: string;
  actorName: string;
  status: "pending" | "settled";
  settledAt: string | null;
  settlementActorName: string | null;
  refundMethod: string | null;
}

export interface PurchaseDetail extends Purchase {
  history: { id: string; createdAt: string; actorName: string; billable: boolean; items: ReceiptItem[] }[];
  payments: SupplierEntry[];
  returns: SupplierReturn[];
}

export interface OrderAction {
  orderId?: string;
  receiptItemId?: string;
  returnReceiptId?: string;
  correctReturnId?: string;
  settleReturnId?: string;
  settlementId?: string;
  payment?: true;
  paymentId?: string;
  status?: "sent" | "cancelled";
  label: string;
  body?: { requestId: string; [field: string]: unknown };
}

export type SubmitOrder = (action: OrderAction) => void;

export function orderMoney(order: Pick<Purchase, "currencyCode" | "currencyMinorUnit">, value: MinorAmount) {
  return formatMoney(value, order.currencyCode, order.currencyMinorUnit);
}

export function receiptCost(item: Purchase["items"][number], currencyCode: string, qty: number) {
  const product = item.product;
  if (!product?.trackStock) return null;
  let opening = BigInt(0);
  if (product.currentStock > 0) {
    if (product.unitCostCurrencyCode && product.unitCostCurrencyCode !== currencyCode) return { mismatch: product.unitCostCurrencyCode };
    if (product.unitCost == null || !product.unitCostCurrencyCode) return { unknown: true };
    // The opening balance can predate the exact carrying value stored on later movements.
    opening = product.stockValue == null ? BigInt(product.currentStock) * BigInt(product.unitCost) : BigInt(product.stockValue);
  }
  if (!Number.isInteger(qty) || qty <= 0 || qty > item.remainingQty) return null;
  const units = BigInt(product.currentStock) + BigInt(qty);
  const value = opening + BigInt(qty) * BigInt(item.unitPrice);
  return { price: String((value + units / BigInt(2)) / units) };
}

export function orderPath(action: OrderAction) {
  if (!action.orderId) return "/purchase-orders";
  const path = "/purchase-orders/" + encodeURIComponent(action.orderId);
  if (action.status) return path;
  if (action.returnReceiptId) return path + "/receipts/" + encodeURIComponent(action.returnReceiptId) + "/returns";
  if (action.correctReturnId) return path + "/returns/" + encodeURIComponent(action.correctReturnId) + "/corrections";
  if (action.settleReturnId) {
    const claim = path + "/returns/" + encodeURIComponent(action.settleReturnId);
    return action.settlementId ? claim + "/settlements/" + encodeURIComponent(action.settlementId) + "/corrections"
      : claim + "/settle";
  }
  if (action.paymentId) return path + "/payments/" + encodeURIComponent(action.paymentId) + "/corrections";
  if (action.payment) return path + "/payments";
  if (action.receiptItemId) return path + "/receipts/" + encodeURIComponent(action.receiptItemId) + "/corrections";
  return path + "/receive";
}

export function orderRequestPath(action: OrderAction) {
  if (!action.body?.requestId || action.status) throw new Error("Missing purchase reference");
  const query = new URLSearchParams();
  if (action.orderId) query.set("orderId", action.orderId);
  const target = action.paymentId ?? action.receiptItemId ?? action.returnReceiptId ?? action.correctReturnId ?? action.settlementId ?? action.settleReturnId;
  if (target) query.set("targetId", target);
  if (action.settlementId && action.settleReturnId) query.set("returnId", action.settleReturnId);
  const kind = !action.orderId ? "create" : action.paymentId ? "payment-correction" : action.payment ? "payment"
    : action.receiptItemId ? "receipt-correction" : action.returnReceiptId ? "return"
    : action.correctReturnId ? "return-correction"
    : action.settlementId ? "settlement-correction" : action.settleReturnId ? "settlement" : "receive";
  return "/purchase-orders/requests/" + kind + "/" + encodeURIComponent(action.body.requestId) +
    (query.size ? "?" + query.toString() : "");
}
