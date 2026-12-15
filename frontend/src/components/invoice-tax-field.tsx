"use client";

import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function InvoiceTaxField({ value, onChange, invalid, amount, label }: {
  value: string; onChange: (value: string) => void; invalid: boolean; amount: string; label?: string;
}) {
  const t = useTranslations("settings.tax");
  return <div className="space-y-2">
    <Label htmlFor="invoice-tax-rate">{label ?? t("invoiceRate")}</Label>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Input id="invoice-tax-rate" type="text" inputMode="decimal" autoComplete="off" className="w-28"
        value={value} aria-invalid={invalid} aria-describedby={invalid ? "invoice-tax-error" : undefined}
        onChange={event => onChange(event.target.value)} />
      <span className="min-w-0 break-words tabular-nums">{amount}</span>
    </div>
    {invalid && <p id="invoice-tax-error" className="text-sm text-destructive">{t("invalidRate")}</p>}
  </div>;
}
