export const invoiceBalanceRelations = {
  payments: { select: { amount: true, currencyCode: true } },
  balanceUses: { select: { businessId: true, amount: true, currencyCode: true } },
  creditNotes: {
    where: { status: 'applied' },
    select: { status: true, appliedAmount: true, currencyCode: true, customerId: true, businessId: true },
  },
} as const;

export const invoiceBalanceSelect = {
  total: true, currencyCode: true, customerId: true, businessId: true, ...invoiceBalanceRelations,
} as const;

interface InvoiceBalanceInput {
  total: bigint;
  businessId: string;
  customerId: string;
  currencyCode: string;
  payments: readonly { amount: bigint; currencyCode: string }[];
  balanceUses: readonly { businessId: string; currencyCode: string; amount: bigint }[];
  creditNotes: readonly {
    status: string; appliedAmount: bigint; businessId: string; customerId: string; currencyCode: string;
  }[];
}

export function getInvoiceBalance(invoice: InvoiceBalanceInput) {
  const received = invoice.payments.reduce((sum, payment) =>
    payment.currencyCode === invoice.currencyCode ? sum + payment.amount : sum, 0n);
  // Applying or returning an excess reduces only the amount held on the
  // source invoice. Original receipts remain intact for the cash history.
  const used = invoice.balanceUses.reduce((sum, use) =>
    use.businessId === invoice.businessId && use.currencyCode === invoice.currencyCode ? sum + use.amount : sum, 0n);
  const totalPaid = received - used;
  const totalCredited = invoice.creditNotes.reduce((sum, note) => {
    // Older releases allowed assigning a note to another customer's invoice.
    const applies = note.status === 'applied' && note.appliedAmount > 0n &&
      note.businessId === invoice.businessId && note.customerId === invoice.customerId &&
      note.currencyCode === invoice.currencyCode;
    return applies ? sum + note.appliedAmount : sum;
  }, 0n);
  const netTotal = invoice.total > totalCredited ? invoice.total - totalCredited : 0n;
  return {
    totalPaid, totalCredited,
    remaining: netTotal > totalPaid ? netTotal - totalPaid : 0n,
    overpaid: totalPaid > netTotal ? totalPaid - netTotal : 0n,
  };
}

export function statusAfterSettlementChange(invoice: InvoiceBalanceInput) {
  const { remaining, totalPaid, totalCredited } = getInvoiceBalance(invoice);
  if (remaining === 0n) return 'paid';
  return totalPaid + totalCredited > 0n ? 'partial' : 'sent';
}
