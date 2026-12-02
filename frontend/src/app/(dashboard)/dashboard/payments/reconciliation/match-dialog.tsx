"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authService } from "@/lib/auth";
import { base, money, pageSize, Pagination, useLedgerPage, type BankEntry, type Candidate } from "./reconciliation";

export default function MatchDialog({ entry, onClose, onMatched, onRefresh }: {
  entry: BankEntry; onClose: () => void; onMatched: (existing: boolean) => void; onRefresh: () => void;
}) {
  const t = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"changed" | "uncertain" | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const path = base + "/" + encodeURIComponent(entry.id);
  const result = useLedgerPage<Candidate>(path + "/candidates?" + new URLSearchParams({
    q: search, page: String(page), pageSize: String(pageSize),
  }), revision);
  const list = search === query.trim() ? result : null;
  const chosen = list?.data.find(item => (item.paymentId ?? item.id) === selection);
  const amount = money(entry.amount, entry, locale);

  async function confirm() {
    if (!chosen || saving) return;
    setSaving(true);
    setError(null);
    try {
      const response = await authService.fetchWithAuth(path + "/confirm", {
        method: "POST", body: JSON.stringify({ invoiceId: chosen.id, ...(chosen.paymentId && { paymentId: chosen.paymentId }) }),
      });
      if ([400, 404, 409, 422].includes(response.status)) {
        setError("changed");
        setSelection("");
        setRevision(v => v + 1);
        onRefresh();
        return;
      }
      if (!response.ok) throw new Error();
      onMatched(chosen.kind === "payment");
    } catch {
      setError("uncertain");
      onRefresh();
    } finally {
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent showCloseButton={false} className="flex max-h-[90dvh] flex-col overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{t("select")}</DialogTitle>
        <DialogDescription className="break-words">{t("transactionContext", { amount, account: entry.account, reference: entry.reference })}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="search-bank-invoice">{t("search")}</Label>
        <Input id="search-bank-invoice" maxLength={128} autoComplete="off" placeholder={t("searchHint")} value={query}
          disabled={saving} onChange={event => { setQuery(event.target.value); setSelection(""); setPage(1); }} />
      </div>
      {!list ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> :
        list.error ? <div><p role="alert">{t("loadError")}</p><Button variant="link" onClick={() => setRevision(v => v + 1)}>{common("tryAgain")}</Button></div> :
        !list.total ? <p className="text-sm text-muted-foreground">{t("noCandidates")}</p> :
        <fieldset className="min-w-0 space-y-2" disabled={saving}>
          <legend className="mb-2 text-sm font-medium">{t("possibleMatches")}</legend>
          {list.data.map(item => {
            const value = item.paymentId ?? item.id;
            return <label key={value}
              className="flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 has-checked:border-primary has-checked:bg-accent/40">
              <input type="radio" name="bank-invoice" value={value} checked={selection === value}
                className="mt-1.5 accent-primary" onChange={() => { setSelection(value); setError(null); }} />
              <span className="grid min-w-0 flex-1 gap-0.5 break-words text-sm">
                <span className="font-medium">{item.invoiceNumber}</span>
                <span>{item.customerName}</span>
                <span>{t("balance", { amount: money(item.remaining, item, locale) })}</span>
                <span className="text-muted-foreground">{t(item.reason)}{item.kind === "payment" && item.receiptNumber ? " · " + item.receiptNumber : ""}</span>
              </span>
            </label>;
          })}
          <Pagination page={page} total={list.total} onPage={next => { setSelection(""); setPage(next); }} />
        </fieldset>}
      {chosen && <p role="status" className="border-l-2 border-primary pl-3 text-sm">
        {t(chosen.kind === "payment" ? "linkHint" : "postHint", { invoice: chosen.invoiceNumber, amount })}
      </p>}
      {error && <p className="text-sm text-destructive" role="alert">{t(error)}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{common("cancel")}</Button>
        <Button type="button" disabled={!chosen || saving} onClick={confirm}>
          {saving ? t("saving") : t(chosen?.kind === "payment" ? "confirmExisting" : "confirm")}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
