"use client";

import { useEffect, useState } from "react";
import { useLocale } from "next-intl";
import { authService } from "@/lib/auth";

type Account = { id: string; account: string; kind: "bank" | "cash"; currencyCode: string; date: string };
type Props = {
  direction: "incoming" | "outgoing"; currencyCode: string; date: string;
  value: string; onChange: (id: string) => void; disabled: boolean;
  required?: boolean; onSelectedKind?: (kind: Account["kind"] | undefined) => void;
};

export function CashAccountPicker({ direction, currencyCode, date, value, onChange, disabled, required, onSelectedKind }: Props) {
  const english = useLocale() === "en";
  const [accounts, setAccounts] = useState<Account[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const scope = authService.getCacheScope();
    async function load() {
      const response = await authService.fetchWithAuth("/reports/cash-accounts?currencyCode=" + encodeURIComponent(currencyCode),
        { signal: controller.signal, cache: "no-store" });
      if (!response.ok) return;
      const { data } = await response.json();
      if (!controller.signal.aborted && scope === authService.getCacheScope() && Array.isArray(data)) setAccounts(data);
    }
    void load().catch(() => { /* Keep the form and any saved retry usable when the list is unavailable. */ });
    return () => controller.abort();
  }, [currencyCode]);

  const options = accounts.filter(account => account.currencyCode === currencyCode);
  const selected = options.find(account => account.id === value);
  useEffect(() => { onSelectedKind?.(selected?.kind); }, [onSelectedKind, selected?.kind]);
  if (!options.length && !value) return null;
  const tooEarly = (account: Account) => !!date && date < account.date;
  return <label className="grid min-w-0 grid-cols-1 gap-2 text-sm font-medium">
    <span>{direction === "incoming" ? (english ? "Deposit to" : "Rekening penerima")
      : (english ? "Pay from" : "Rekening sumber")}</span>
    <select className="min-h-11 w-full min-w-0 truncate rounded-md border bg-background px-3 font-normal"
      value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
      {!required && <option value="">{english ? "Unassigned" : "Belum ditentukan"}</option>}
      {value && !selected && <option value={value} disabled>{english ? "Previously selected account" : "Rekening yang dipilih sebelumnya"}</option>}
      {options.map(account => <option key={account.id} value={account.id} disabled={tooEarly(account)}>
        {account.kind === "bank" ? "Bank" : english ? "Cash" : "Kas"} · {account.account}
        {tooEarly(account) && (english ? " from " : " mulai ") + account.date}
      </option>)}
    </select>
    {selected && tooEarly(selected) && <span role="alert" className="font-normal text-destructive">
      {english ? "Choose an account active on this date." : "Pilih rekening yang sudah aktif pada tanggal ini."}
    </span>}
  </label>;
}
