export const isSupplierRefund = (kind: string) => kind === 'supplier_refund' || kind === 'supplier_refund_correction';

type PaymentHistory = {
  paidAmount: bigint;
  payments: { kind: string; amount: bigint }[];
  returns: { refundAmount: bigint }[];
};

// The order's running total already includes later installments and signed
// corrections. Returns reduce it as soon as the claim is created, independently
// of when the supplier pays the refund. Recover only the undated residual from
// the full history, then apply the report cutoff to each movement separately.
export function legacyPayment(order: PaymentHistory) {
  const claimed = order.returns.reduce((sum, row) => sum + row.refundAmount, 0n);
  const recorded = order.payments.reduce((sum, row) => isSupplierRefund(row.kind) ? sum : sum + row.amount, 0n);
  const residual = order.paidAmount + claimed - recorded;
  return residual > 0n ? residual : 0n;
}
