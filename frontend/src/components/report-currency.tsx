"use client";

import { useTranslations } from "next-intl";

export interface ReportCurrency {
  currencyCode: string;
  currencyMinorUnit: number;
  availableCurrencies: string[];
}

export function CurrencyPicker({ value, options, onChange }: {
  value: string; options: string[]; onChange: (value: string) => void;
}) {
  const t = useTranslations("billingLedger");
  return <label className="flex items-center gap-2 text-sm">
    {t("currency")}
    <select className="rounded-md border bg-background px-3 py-2" value={value}
      onChange={event => onChange(event.target.value)}>
      {options.map(code => <option key={code} value={code}>{code}</option>)}
    </select>
  </label>;
}
