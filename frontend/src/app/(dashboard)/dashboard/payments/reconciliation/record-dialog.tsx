"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { BankDate, base, money, pageSize, Pagination, useLedgerPage, type BankEntry, type BankRecord } from "./reconciliation";

function RecordPicker({ path, statementDate, selected, choose, disabled }: {
  path: string; statementDate: string; selected: BankRecord | null; choose: (value: BankRecord | null) => void; disabled: boolean;
}) {
  const t = useTranslations("bankRecords"), bank = useTranslations("bankReconciliation"), common = useTranslations("common");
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
  const result = useLedgerPage<BankRecord>(path + "/records?" + params, revision);
  const list = search === query.trim() ? result : null;
  return <>
    <label className="grid gap-1.5 font-medium">{t("search")}
      <Input type="search" maxLength={128} className="h-11" value={query} autoComplete="off" disabled={disabled}
        onChange={event => { setQuery(event.target.value); choose(null); setPage(1); }} />
    </label>
    {!list ? <p role="status">{bank("loading")}</p> : list.error ? <div className="space-y-2">
      <p role="alert">{bank("loadError")}</p>
      <Button type="button" variant="outline" disabled={disabled} onClick={() => setRevision(v => v + 1)}>{common("tryAgain")}</Button>
    </div> : !list.total ? <p role="status">{t("empty")}</p> :
      <fieldset className="min-w-0 space-y-2" disabled={disabled}>
        <legend className="mb-2 text-muted-foreground">{t("available")}</legend>
        {list.data.map(item => <label key={item.kind + ":" + item.id} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/5">
          <input type="radio" name="bank-record" disabled={item.beforeOpening} className="mt-1 size-4 shrink-0 accent-primary"
            checked={item.kind === selected?.kind && item.id === selected.id} onChange={() => choose(item)} />
          <span className="min-w-0 space-y-1 break-words">
            <strong className="block font-medium">{t(item.kind)} · {item.label}</strong>
            <span className="block tabular-nums">{money(item.amount, item, locale)}</span>
            <span className="block text-muted-foreground"><BankDate date={item.date} statementDate={statementDate} /></span>
            {item.beforeOpening && <span className="block font-medium text-destructive">{bank("beforeOpening")}</span>}
          </span>
        </label>)}
        <Pagination page={page} total={list.total} onPage={value => { setPage(value); choose(null); }} />
      </fieldset>}
  </>;
}

export default function RecordDialog({ entry, onClose, onSaved, onReload }: {
  entry: BankEntry; onClose: () => void; onSaved: () => void; onReload: () => void;
}) {
  const t = useTranslations("bankRecords"), bank = useTranslations("bankReconciliation");
  const common = useTranslations("common"), correction = useTranslations("bankCorrection");
  const locale = useLocale();
  const { isOnline } = useSync();
  const title = useRef<HTMLHeadingElement>(null);
  const [selected, choose] = useState<BankRecord | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const path = base + "/" + encodeURIComponent(entry.id);
  const unlink = !!entry.recordKind;
  const outgoing = entry.direction === "outgoing";
  const valid = unlink ? !!reason.trim() : !!selected;
  const moneyLabel = money(entry.amount, entry, locale);

  async function confirm() {
    if (!navigator.onLine || saving || error || !valid) return;
    setSaving(true);
    try {
      const response = await authService.fetchWithAuth(path + (unlink ? "/unlink-record" : "/record"), {
        method: "POST", body: JSON.stringify({ expectedVersion: entry.version,
          ...(unlink ? { reason: reason.trim() } : { kind: selected?.kind, id: selected?.id }) }),
      });
      if (response.ok) onSaved();
      else if (response.status === 403) setError(correction("denied"));
      else if ([400, 404, 409, 422].includes(response.status)) setError(t("changed"));
      else setError(bank("uncertain"));
    } catch { setError(bank("uncertain")); }
    finally { setSaving(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) (error ? onReload : onClose)(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      showCloseButton={!saving} onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle tabIndex={-1} ref={title} className="outline-none">{t(unlink ? "unlink" : "select")}</DialogTitle>
        <DialogDescription className="break-words">
          {bank(outgoing ? "outgoingContext" : "transactionContext", { amount: moneyLabel, account: entry.account, reference: entry.reference })}
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm">
        <p className="break-words"><BankDate date={entry.date} />{entry.description}</p>
        {error ? <p role="alert" className="text-destructive">{error}</p> : entry.recordKind ? <>
          <p className="break-words rounded-lg bg-muted p-3 font-medium">{t(entry.recordKind)} · {entry.recordLabel}</p>
          <p>{t(entry.recordKind === "internalIn" || entry.recordKind === "internalOut" ? "unlinkTransfer" :
            entry.recordKind === "posRefund" ? "unlinkPosRefund" : "unlinkHint")}</p>
          <label className="grid gap-1.5 font-medium">{correction("reason")}
            <Textarea required maxLength={500} disabled={saving} value={reason} onChange={event => setReason(event.target.value)} />
          </label>
        </> : <>
          <p>{t(outgoing ? "outgoingHint" : "incomingHint")}</p>
          <RecordPicker path={path} statementDate={entry.date} selected={selected} choose={choose} disabled={saving} />
        </>}
      </div>
      <div className="space-y-3 border-t p-4">
        {!error && selected && <p role="status" className="max-h-[20dvh] overflow-y-auto break-words text-sm">
          {t(selected.kind === "posRefund" ? "posRefundPreview" : "preview", { amount: moneyLabel, label: selected.label })}
        </p>}
        {!isOnline && !error && <p role="status" className="text-sm">{t("offline")}</p>}
        <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
          <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={error ? onReload : onClose}>{common("cancel")}</Button>
          {error ? <Button type="button" className="h-11" onClick={onReload}>{correction("reload")}</Button> :
            <Button type="button" className="min-h-11 whitespace-normal" disabled={!valid || !isOnline || saving} onClick={confirm}>
              {saving ? bank("saving") : t(unlink ? "confirmUnlink" : "confirm")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
