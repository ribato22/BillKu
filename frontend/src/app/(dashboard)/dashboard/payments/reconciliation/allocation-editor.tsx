"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toMinorUnits, type MinorAmount } from "@/lib/money";
import { money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

export interface Choice {
  invoiceId: string; invoiceNumber: string; customerName: string; customerId: string; available: MinorAmount; step: number;
  canReceiveExcess?: boolean;
}
export type Selected = Choice & { input: string };
type Page = { data: Choice[]; total: number };

export function inputFor(amount: number, digits: number) {
  if (!amount) return "";
  const value = String(amount).padStart(digits + 1, "0");
  return digits ? value.slice(0, -digits) + "." + value.slice(-digits) : value;
}

export function checkedAmount(line: Selected, entry: BankEntry) {
  const amount = toMinorUnits(line.input.trim().replace(",", "."), entry.currencyMinorUnit);
  if (!Number.isSafeInteger(amount) || amount <= 0) return { amount: 0, error: "invalid" };
  if (amount % line.step) return { amount, error: "step" };
  if (BigInt(amount) > BigInt(line.available) && !entry.allocations?.some(a =>
    a.invoiceId === line.invoiceId && a.amount - (a.excess ?? 0) === amount)) {
    return { amount, error: "exceeds" };
  }
  return { amount, error: null };
}

export function AllocationEditor({ entry, selected, change, left, first, path, disabled, eligible, excessInvoiceId, onExcess }: {
  entry: BankEntry; selected: Selected[]; change: (value: Selected[]) => void; left: bigint; first: Page; path: string; disabled: boolean;
  eligible: Selected[]; excessInvoiceId: string | null; onExcess: (id: string | null) => void;
}) {
  const t = useTranslations("bankAllocation");
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const format = (value: MinorAmount) => money(value, entry, locale);
  const params = new URLSearchParams({ q: search, page: String(page), pageSize: String(pageSize) });
  const customer = selected[0];
  function add(item: Choice) {
    const cap = left < BigInt(item.available) ? left : BigInt(item.available);
    const amount = cap > 0 ? Number(cap - cap % BigInt(item.step)) : 0;
    change([...selected, { ...item, input: inputFor(amount, entry.currencyMinorUnit) }]);
  }
  function options(list: Page) {
    return <>
      {!list.total && <p role="status">{t("empty")}</p>}
      {list.data.map(item => {
        const chosen = selected.some(line => line.invoiceId === item.invoiceId);
        const other = !!customer && customer.customerId !== item.customerId;
        return <div key={item.invoiceId} className="flex items-center justify-between gap-2 border-t py-2">
          <div className="min-w-0 break-words">
            <p className="font-medium">{item.invoiceNumber}</p>
            <p>{item.customerName}</p>
            <p className="text-xs text-muted-foreground">{other ? t("other") : t("available", { amount: format(item.available) })}</p>
          </div>
          <Button type="button" variant="outline" className="min-h-11" disabled={disabled || chosen || other || selected.length >= 20}
            aria-label={t("add", { number: item.invoiceNumber })} onClick={() => add(item)}>{t(chosen ? "added" : "choose")}</Button>
        </div>;
      })}
      <Pagination page={page} total={list.total} onPage={setPage} />
    </>;
  }
  return <fieldset disabled={disabled} className="min-w-0 space-y-3">
    <legend className="mb-2">{t("scope")}</legend>
    {customer && <p className="break-words font-medium">{customer.customerName} · {selected.length}/20</p>}
    {selected.map(line => {
      const { error } = checkedAmount(line, entry);
      const previousCredit = entry.allocations?.find(a => a.invoiceId === line.invoiceId)?.excess;
      return <div className="space-y-1.5 rounded-lg border p-3" key={line.invoiceId}>
        <p className="break-words font-semibold">{line.invoiceNumber}</p>
        <p className="text-xs text-muted-foreground">{t("available", { amount: format(line.available) })}</p>
        {!!previousCredit && <p className="text-xs text-muted-foreground">
          {locale === "id" ? "Saldo lebih pada kuitansi lama" : "Credit on previous receipt"} · {format(previousCredit)}
        </p>}
        <div className="flex items-center gap-2">
          <Input inputMode={entry.currencyMinorUnit ? "decimal" : "numeric"} className="h-11 min-w-0"
            aria-label={t("amount", { number: line.invoiceNumber })} aria-invalid={!!error}
            maxLength={30} autoComplete="off" value={line.input} onChange={e => {
              change(selected.map(current => current === line ? { ...line, input: e.target.value } : current));
            }} />
          <Button type="button" variant="outline" className="min-h-11" aria-label={t("removeLabel", { number: line.invoiceNumber })}
            onClick={() => change(selected.filter(current => current !== line))}>{t("remove")}</Button>
        </div>
        {error && <p role="alert" className="text-destructive">{t(error, { step: format(line.step) })}</p>}
      </div>;
    })}
    {left > 0 && selected.length >= 2 && !!eligible.length && <div className="space-y-2 rounded-lg border bg-accent/30 p-3">
      <label className="flex min-h-11 cursor-pointer items-start gap-3 font-medium">
        <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-primary" checked={excessInvoiceId !== null}
          onChange={event => onExcess(!event.target.checked ? null : eligible.length === 1 ? eligible[0].invoiceId : "")} />
        <span className="break-words">{locale === "id" ? "Simpan sisa" : "Save the remaining"} {format(String(left))}{" "}
          {locale === "id" ? "sebagai saldo pelanggan ini." : "as credit for this customer."}</span>
      </label>
      {excessInvoiceId !== null && <label className="grid min-w-0 gap-1.5">
        {locale === "id" ? "Cantumkan saldo pada kuitansi" : "Show the credit on this receipt"}
        <select required className="h-11 w-full min-w-0 rounded-md border bg-background px-2" value={excessInvoiceId}
          onChange={event => onExcess(event.target.value)}>
          <option value="">{locale === "id" ? "Pilih faktur yang dilunasi" : "Select a fully covered invoice"}</option>
          {eligible.map(line => <option key={line.invoiceId} value={line.invoiceId}>{line.invoiceNumber}</option>)}
        </select>
      </label>}
    </div>}
    <label className="grid gap-1.5 font-medium">{t("search")}
      <Input type="search" value={query} maxLength={128} className="h-11" autoComplete="off"
        onChange={event => { setQuery(event.target.value); setPage(1); }} />
    </label>
    {query.trim() !== search ? <p role="status">{t("searching")}</p> : !search && page === 1 ? options(first) :
      <SearchResults path={path + "?" + params}>{options}</SearchResults>}
  </fieldset>;
}

function SearchResults({ path, children }: { path: string; children: (list: Page) => React.ReactNode }) {
  const t = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const [revision, setRevision] = useState(0);
  const result = useLedgerPage<Choice>(path, revision);
  if (!result) return <p role="status">{t("loading")}</p>;
  if (result.error) return <div>
    <p role="alert">{t("loadError")}</p>
    <Button type="button" variant="outline" onClick={() => setRevision(n => n + 1)}>{common("tryAgain")}</Button>
  </div>;
  return children(result);
}
