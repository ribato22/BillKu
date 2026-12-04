const agingKeys = ["current", "days1_6", "days7_14", "days15_30", "days31_plus"] as const;
export type AgingKey = typeof agingKeys[number];

export function isAgingKey(value: string | null): value is AgingKey {
  return agingKeys.some(key => key === value);
}

export function agingReportHref(key: AgingKey, currencyCode: string) {
  return "/dashboard/receivables?" + new URLSearchParams({ aging: key, currencyCode });
}

export function agingPaymentHref(invoiceId: string, key: AgingKey, currencyCode: string) {
  return "/dashboard/payments/new?" + new URLSearchParams({ invoiceId, from: "receivables", aging: key, currencyCode });
}
