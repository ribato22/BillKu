"use client";

import { useLocale } from "next-intl";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { DiscountInput } from "@/lib/invoice-discount";

export function InvoiceDiscountField({ value, onChange, currencyCode, amount, invalid }: {
  value: DiscountInput; onChange: (input: DiscountInput) => void; currencyCode: string; amount: string; invalid: boolean;
}) {
  const english = useLocale() === "en";
  const percent = value.type === "percent";
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Label htmlFor="invoice-discount">{english ? "Discount" : "Diskon"}</Label>
      {value.value && !invalid && <span className="min-w-0 wrap-anywhere text-sm tabular-nums">−{amount}</span>}
    </div>
    <div className="flex gap-2">
      <select id="invoice-discount-type" aria-label={english ? "Discount type" : "Jenis diskon"}
        className="min-h-11 rounded-md border border-input bg-card px-2 text-base"
        value={value.type} onChange={event => onChange({ type: event.target.value === "amount" ? "amount" : "percent", value: "" })}>
        <option value="percent">%</option>
        <option value="amount">{currencyCode}</option>
      </select>
      <Input id="invoice-discount" type="text" inputMode={percent ? "numeric" : "decimal"} autoComplete="off"
        placeholder="0" className="min-h-11 min-w-0 flex-1 tabular-nums" value={value.value}
        aria-invalid={invalid} aria-describedby={invalid ? "invoice-discount-error" : undefined}
        onChange={event => onChange({ ...value, value: event.target.value })} />
    </div>
    {invalid && <p id="invoice-discount-error" className="text-sm text-destructive">
      {percent ? english ? "Enter a whole number from 0 to 100." : "Masukkan bilangan bulat dari 0 sampai 100."
        : english ? "Enter a valid amount up to the subtotal." : "Masukkan nominal yang valid, maksimal sebesar subtotal."}
    </p>}
  </div>;
}
