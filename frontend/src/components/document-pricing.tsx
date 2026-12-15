"use client";

import { useTranslations } from "next-intl";
import { InvoiceDiscountField } from "@/components/invoice-discount-field";
import { InvoiceTaxField } from "@/components/invoice-tax-field";
import { invoiceDiscount, type DiscountInput } from "@/lib/invoice-discount";
import { percentFromBps, percentToBps, taxInMinorUnits } from "@/lib/invoice-tax";
import { formatMoney, type MinorAmount } from "@/lib/money";

export function documentPricing(subtotal: number, digits: number, input: DiscountInput, rate: string) {
  const discount = invoiceDiscount(input, subtotal, digits);
  const rateBps = percentToBps(rate);
  const taxable = discount ? subtotal - discount.discountAmount : NaN;
  const taxAmount = rateBps === null ? NaN : taxInMinorUnits(taxable, rateBps);
  const total = taxable + taxAmount;
  const payload = discount && rateBps !== null && Number.isSafeInteger(total) ? {
    discountType: discount.discountType, discountValue: discount.discountValue,
    taxEnabled: rateBps > 0, taxRateBps: rateBps,
  } : null;
  return { subtotal, discount, rateBps, taxAmount, total, payload };
}

export function DocumentPricing({ pricing, currencyCode, digits, discount, onDiscount, rate, onRate, totalLabel }: {
  pricing: ReturnType<typeof documentPricing>; currencyCode: string; digits: number;
  discount: DiscountInput; onDiscount: (input: DiscountInput) => void;
  rate: string; onRate: (rate: string) => void; totalLabel: string;
}) {
  const t = useTranslations();
  const money = (amount: number) => Number.isSafeInteger(amount) ? formatMoney(amount, currencyCode, digits) : "—";
  return <div className="min-w-0 space-y-3 border-t border-dashed pt-3 text-sm">
    <div className="flex flex-wrap justify-between gap-2">
      <span>{t("invoiceDetail.subtotal")}</span><span className="bk-amount">{money(pricing.subtotal)}</span>
    </div>
    <InvoiceDiscountField value={discount} onChange={onDiscount} currencyCode={currencyCode}
      amount={money(pricing.discount?.discountAmount ?? NaN)} invalid={Number.isSafeInteger(pricing.subtotal) && !pricing.discount} />
    <InvoiceTaxField label={t("settings.tax.vatRate")} value={rate} onChange={onRate}
      invalid={pricing.rateBps === null} amount={money(pricing.taxAmount)} />
    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 font-semibold">
      <span>{totalLabel}</span>
      <span className="bk-amount ms-auto text-xl font-bold" aria-live="polite">{money(pricing.total)}</span>
    </div>
  </div>;
}

export interface DocumentAmounts {
  subtotal: number; discountAmount: number; taxAmount: number; total: number;
  discountType?: string | null; discountValue?: number; taxEnabled: boolean; taxRateBps: number;
}

export function PricingBreakdown({ document, digits }: {
  document: { currencyCode: string; subtotal?: MinorAmount; discountAmount?: MinorAmount; taxAmount?: MinorAmount; taxRateBps?: number; taxEnabled?: boolean };
  digits?: number;
}) {
  const t = useTranslations();
  const { subtotal, discountAmount, taxAmount } = document;
  const taxRateBps = document.taxEnabled === false ? 0 : document.taxRateBps;
  if (subtotal === undefined || (!Number(discountAmount) && !Number(taxAmount) && !taxRateBps)) return null;
  const row = (label: string, amount: MinorAmount) =>
    <div className="flex flex-wrap justify-between gap-x-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="bk-amount ms-auto">{formatMoney(amount, document.currencyCode, digits)}</dd>
    </div>;
  return <dl className="space-y-1 text-sm print:break-inside-avoid">
    {row(t("invoiceDetail.subtotal"), subtotal)}
    {!!Number(discountAmount) && row(t("invoiceDetail.discount"), "-" + discountAmount)}
    {(!!Number(taxAmount) || !!taxRateBps) && row(t("invoiceNew.tax") + (taxRateBps ? " (" + percentFromBps(taxRateBps) + "%)" : ""), taxAmount ?? 0)}
  </dl>;
}
