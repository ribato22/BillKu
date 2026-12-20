"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BankDate, money, pageSize, Pagination, useLedgerPage, type Candidate } from "./reconciliation";

export function SeparatePayment({ checked, onChange, disabled }: {
  checked: boolean; onChange: (value: boolean) => void; disabled: boolean;
}) {
  const t = useTranslations("bankReconciliation");
  return <div className="rounded-lg border border-amber-400/60 px-3 pt-3 text-sm">
    <p id="nearby-payment-hint">{t("nearbyHint")}</p>
    <label className="flex min-h-11 cursor-pointer items-center gap-3 font-medium">
      <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={checked} disabled={disabled}
        aria-describedby="nearby-payment-hint" onChange={event => onChange(event.target.checked)} />
      {t("separatePayment")}
    </label>
  </div>;
}

export default function CandidatePicker({ path, statementDate, correction, disabled, selected, onSelect }: {
  path: string; statementDate: string; correction?: "move" | "relink"; disabled: boolean;
  selected: Candidate | null; onSelect: (candidate: Candidate | null) => void;
}) {
  const t = useTranslations("bankReconciliation");
  const correct = useTranslations("bankCorrection");
  const common = useTranslations("common");
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const params = new URLSearchParams({ q: search, page: String(page), pageSize: String(pageSize) });
  if (correction) params.set("correction", correction);
  if (correction !== "relink") params.set("includeExcess", "true");
  const result = useLedgerPage<Candidate>(path + "/candidates?" + params, revision);
  const list = search === query.trim() ? result : null;

  return <>
    <div className="space-y-1.5">
      <Label htmlFor="search-bank-invoice">{correction ? correct("search") : t("search")}</Label>
      <Input id="search-bank-invoice" maxLength={128} autoComplete="off" placeholder={t("searchHint")}
        value={query} disabled={disabled} onChange={event => { setQuery(event.target.value); onSelect(null); setPage(1); }} />
    </div>
    {!list ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> :
      list.error ? <div><p role="alert">{t("loadError")}</p><Button type="button" variant="link" disabled={disabled} onClick={() => setRevision(v => v + 1)}>{common("tryAgain")}</Button></div> :
      !list.total ? <p className="text-sm text-muted-foreground">{correction === "relink" ? correct("noPayments") : t("noCandidates")}</p> :
      <fieldset className="min-w-0 space-y-2" disabled={disabled}>
        <legend className="mb-2 text-sm font-medium">{correction ? correct("destination") : t("possibleMatches")}</legend>
        {list.data.map(item => {
          const value = item.paymentId ?? item.id;
          return <label key={value}
            className="flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 has-checked:border-primary has-checked:bg-accent/40">
            <input type="radio" name="bank-invoice" value={value} disabled={item.beforeOpening}
              checked={value === (selected?.paymentId ?? selected?.id)}
              className="mt-1.5 accent-primary" onChange={() => onSelect(item)} />
            <span className="grid min-w-0 flex-1 gap-0.5 break-words text-sm">
              <span className="font-medium">{item.invoiceNumber}</span>
              <span>{item.customerName}</span>
              <span>{t("balance", { amount: money(item.remaining, item, locale) })}</span>
              {item.kind === "payment" && item.paymentDate && <BankDate date={item.paymentDate} statementDate={statementDate} payment />}
              {item.beforeOpening && <span className="font-medium text-destructive">{t("beforeOpening")}</span>}
              {item.nearbyVersion && <span className="font-medium">{correction ? correct("move") : t("newPayment")}</span>}
              {item.excess ? <span className="font-medium text-primary">
                {locale === "id" ? "Kelebihan" : "Excess"} {money(item.excess, item, locale)}
              </span> : <span className="text-muted-foreground">{t(item.reason)}{item.receiptNumber ? " · " + item.receiptNumber : ""}</span>}
            </span>
          </label>;
        })}
        <Pagination page={page} total={list.total} onPage={next => { onSelect(null); setPage(next); }} />
      </fieldset>}
  </>;
}
