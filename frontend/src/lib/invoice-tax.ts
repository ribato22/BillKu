export type InvoiceTax = { taxEnabled: boolean; taxRateBps: number };
export type BusinessTax = { defaultTaxEnabled: boolean; defaultTaxRateBps: number; taxId: string | null };

export function percentToBps(value: string): number | null {
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const rate = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return rate <= 10000 ? rate : null;
}

export function percentFromBps(bps: number): string {
  return String(bps / 100);
}

export function taxInMinorUnits(taxable: number, bps: number): number {
  if (!Number.isSafeInteger(taxable) || taxable < 0 || !Number.isSafeInteger(bps) || bps < 0) return NaN;
  return Number((BigInt(taxable) * BigInt(bps) + BigInt(5000)) / BigInt(10000));
}

export function businessTaxFrom(data: BusinessTax & { id: string }, businessId: string): BusinessTax {
  if (data?.id !== businessId || typeof data.defaultTaxEnabled !== "boolean" ||
    !Number.isInteger(data.defaultTaxRateBps) || data.defaultTaxRateBps < 0 || data.defaultTaxRateBps > 10000) {
    throw new Error("Tax settings unavailable");
  }
  return { defaultTaxEnabled: data.defaultTaxEnabled, defaultTaxRateBps: data.defaultTaxRateBps, taxId: data.taxId ?? null };
}

// Local drafts may predate business defaults and store a percentage instead of basis points.
export function localInvoiceTax(data: { taxEnabled?: unknown; taxRateBps?: unknown; taxRate?: unknown; tax?: unknown }): InvoiceTax {
  if (data.taxRateBps !== undefined) {
    if (typeof data.taxRateBps !== "number" || !Number.isSafeInteger(data.taxRateBps) || data.taxRateBps < 0) {
      throw new Error("Tarif pajak draf tidak valid.");
    }
    return { taxEnabled: data.taxEnabled === true, taxRateBps: data.taxRateBps };
  }
  if (data.taxRate !== undefined) {
    const bps = percentToBps(String(data.taxRate));
    if (bps === null) throw new Error("Periksa tarif pajak pada draf.");
    return { taxEnabled: typeof data.taxEnabled === "boolean" ? data.taxEnabled : bps > 0, taxRateBps: bps };
  }
  if (data.taxEnabled === undefined && typeof data.tax === "number" && data.tax > 0) {
    throw new Error("Tarif pajak draf belum tersedia. Periksa draf sebelum menyinkronkan.");
  }
  return { taxEnabled: data.taxEnabled === true, taxRateBps: 1100 };
}
