"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft, Printer, RefreshCw } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";
import { receiptDate, receiptPath } from "@/lib/receipts";
import { endpoint, groupByCustomer, type Source, type Use } from "./balance";
import { readBalanceAttempt, type Selection } from "./balance-attempt";
import { UseBalanceDialog } from "./use-balance-dialog";

export default function CustomerBalances() {
  const { business, user, role } = useAuth();
  if (!business || !user || role !== "owner") return null;
  const storageKey = `customer-balance:${business.id}:${user.id}`;
  return <Suspense><Balances key={storageKey} storageKey={storageKey} business={business.name} /></Suspense>;
}

function Balances({ business, storageKey }: { business: string; storageKey: string }) {
  const t = useTranslations("customerBalances");
  const common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const sourceId = useSearchParams().get("source");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ revision: number; rows: Source[]; error?: boolean } | null>(null);
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState(() => readBalanceAttempt(storageKey));
  const [selection, setSelection] = useState<Selection | null>(pending);
  const [proof, setProof] = useState<{ source: Source; item: Use; saved?: string } | null>(null);
  const [cancelled, setCancelled] = useState<string | null>(null);
  const reload = () => setRevision(value => value + 1);

  useEffect(() => {
    if (!isOnline) return;
    const controller = new AbortController();
    async function load() {
      try {
        const res = await authService.fetchWithAuth(endpoint, { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const { data } = await res.json();
        if (!Array.isArray(data)) throw new Error();
        if (!controller.signal.aborted) setResult({ revision, rows: data });
      } catch {
        if (!controller.signal.aborted) setResult({ revision, rows: [], error: true });
      }
    }
    void load();
    return () => controller.abort();
  }, [revision, isOnline]);

  const rows = result?.rows ?? [];
  const term = search.trim().toLowerCase();
  const groups = groupByCustomer(rows).filter(g => sourceId
    ? g.rows.some(row => row.invoiceId === sourceId)
    : [g.name, g.code, ...g.rows.map(row => row.invoiceNumber)].some(value => value.toLowerCase().includes(term)));

  return <div className="min-w-0 space-y-5">
    <Link href="/dashboard/payments" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:underline">
      <ArrowLeft size={16} aria-hidden />{t("back")}
    </Link>
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="max-w-2xl space-y-1">
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>
      <Button variant="outline" className="min-h-11" onClick={reload} disabled={!isOnline || result?.revision !== revision}>
        <RefreshCw aria-hidden />{t("refresh")}
      </Button>
    </header>
    {pending && !selection && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
      <p className="break-words">{pending.source.invoiceNumber} · {t("uncertain")}</p>
      <Button variant="outline" className="min-h-11" onClick={() => setSelection(pending)}>{t("retry")}</Button>
    </div>}
    {cancelled && <p role="status" className="rounded-lg border p-3 text-sm font-medium">{t("cancelledStatus", { proof: cancelled })}</p>}
    {sourceId ? <Link className="text-sm text-primary underline" href="/dashboard/payments/customer-balances">{t("all")}</Link>
      : rows.length > 0 && <Input className="min-h-11 max-w-md" type="search" value={search} aria-label={t("search")}
        onChange={event => setSearch(event.target.value)} placeholder={t("search")} />}
    {!isOnline ? <p role="status">{t("offline")}</p> :
      !result || result.revision !== revision ? <p role="status">{common("loading")}</p> :
      result.error ? <p role="alert">{t("failed")}</p> :
      !groups.length ? <p role="status" className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
        {term || sourceId ? common("noResults") : t("empty")}
      </p> : groups.map(group => <section aria-label={group.name + " · " + group.code} key={group.key}
        className="divide-y rounded-xl border bg-card text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 p-4">
          <h2 className="break-words text-lg font-semibold">{group.name} · {group.code}</h2>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-muted-foreground">{t("available")}</span>
            <span className="break-all text-xl font-semibold tabular-nums">{group.total}</span>
          </div>
        </div>
        {group.rows.map(source => <article key={source.invoiceId} aria-label={source.invoiceNumber}
          className={"space-y-3 p-4 " + (source.invoiceId === sourceId ? "bg-muted/50" : "")}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="break-words text-muted-foreground">{t("source")} · <Link className="font-medium text-primary underline underline-offset-2"
                href={"/dashboard/invoices/" + encodeURIComponent(source.invoiceId)}>{source.invoiceNumber}</Link></h3>
              <p className="break-all font-medium tabular-nums">{formatMoney(source.available, source.currencyCode, source.currencyMinorUnit)}</p>
            </div>
            {!pending && BigInt(source.available) > BigInt(0) && !source.pendingPosting && <div className="flex flex-wrap gap-2">
              {source.targets.length > 0 && <Button className="min-h-11" onClick={() => setSelection({ source, kind: "apply" })}>{t("apply")}</Button>}
              <Button variant="outline" className="min-h-11" onClick={() => setSelection({ source, kind: "refund" })}>{t("refund")}</Button>
            </div>}
          </div>
          {source.pendingPosting ? <p>{t("pending")}</p> : !source.targets.length && BigInt(source.available) > BigInt(0) &&
            <p className="text-muted-foreground">{t("noTargets")}</p>}
          {source.history.length > 0 && <details>
            <summary className="cursor-pointer py-2 font-medium">{t("history", { count: source.history.length })}</summary>
            <ul className="divide-y">
              {source.history.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0 space-y-1">
                  {item.reversal && <p className="font-semibold">{t(item.reversal.action === "cancel" ? "cancelled" : "corrected")}</p>}
                  <p className="break-words">{item.kind === "refund" ? t("refunded") : t("applied", { number: item.targetInvoiceNumber ?? "" })}</p>
                  <p className="break-all text-xs text-muted-foreground">{receiptDate(item.date, locale)} · {item.proofNumber}</p>
                  {item.reversal?.replacementProofNumber && <p className="wrap-anywhere text-xs">
                    {t("replacement")} · {item.reversal.replacementProofNumber}
                  </p>}
                </div>
                <p className={"break-all font-medium tabular-nums" + (item.reversal ? " text-muted-foreground line-through" : "")}>
                  {formatMoney(item.amount, source.currencyCode, source.currencyMinorUnit)}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button className="min-h-11" variant="outline" onClick={() => setProof({ source, item })}>
                    {t(item.reversal ? "changeDetail" : "proof")}
                  </Button>
                  {!pending && !item.reversal && !source.pendingPosting && (["correct", "cancel"] as const).map(action =>
                    <Button key={action} variant="ghost" className={"min-h-11 px-2" + (action === "cancel" ? " text-destructive" : "")}
                      onClick={() => setSelection({ source, kind: item.kind, change: { action, original: item } })}>
                      {t(action)}
                    </Button>)}
                </div>
              </li>)}
            </ul>
          </details>}
        </article>)}
      </section>)}
    {selection && <UseBalanceDialog {...selection} storageKey={storageKey} initial={pending}
      onClose={check => {
        setSelection(null);
        setPending(readBalanceAttempt(storageKey));
        if (check) reload();
      }}
      onSaved={item => {
        const original = selection.change?.original.proofNumber;
        setCancelled(item ? null : original ?? null);
        if (item) setProof({ source: selection.source, item, saved: original ? t("correctedStatus", { proof: original }) : t("saved") });
        setPending(readBalanceAttempt(storageKey));
        setSelection(null);
        reload();
        void refreshReminderLedger().catch(() => {});
      }} />}
    {proof && <Proof {...proof} business={business} onClose={() => setProof(null)} />}
  </div>;
}

function Proof({ source, item, business, saved, onClose }: {
  source: Source; item: Use; business: string; saved?: string; onClose: () => void;
}) {
  const t = useTranslations("customerBalances");
  const locale = useLocale();
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent id="customer-balance-proof" className="max-h-[90dvh] overflow-y-auto break-words">
      <DialogHeader className="pr-5 text-left">
        {saved && <p role="status" className="text-sm font-medium text-primary print:hidden">{saved}</p>}
        <DialogTitle>{t(item.reversal ? item.reversal.action === "cancel" ? "cancelled" : "corrected" :
          item.kind === "refund" ? "refundProof" : "applyProof")}</DialogTitle>
        <DialogDescription>{item.proofNumber} · {receiptDate(item.date, locale)} WIB</DialogDescription>
      </DialogHeader>
      {item.reversal && <p className="rounded-lg border p-3 font-semibold">{t("inactive")}</p>}
      <p className="font-medium">{business}</p>
      <p className="break-all text-2xl font-semibold tabular-nums">{formatMoney(item.amount, source.currencyCode, source.currencyMinorUnit)}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 border-y py-4 text-sm [&_dt]:text-muted-foreground">
        <dt>{t("customer")}</dt><dd>{source.customerName}</dd>
        <dt>{t("source")}</dt><dd>{source.invoiceNumber}</dd>
        {item.kind === "refund" ? <><dt>{t("via")}</dt><dd>{t(item.method === "cash" ? "cash" : "transfer")}</dd></> :
          <><dt>{t("target")}</dt><dd>{item.targetInvoiceNumber}</dd><dt>{t("receipt")}</dt><dd>{item.receiptNumber}</dd></>}
        <dt className="print:hidden">{t("by")}</dt><dd className="print:hidden">{item.actorName}</dd>
        <dt className="print:hidden">{t("reason")}</dt><dd className="print:hidden">{item.reason}</dd>
      </dl>
      {item.reversal ? <div className="space-y-2 text-sm">
        <p>{receiptDate(item.reversal.createdAt, locale)} WIB <span className="print:hidden">· {item.reversal.actorName}</span></p>
        <p className="print:hidden">{t("changeReason")} · {item.reversal.reason}</p>
        {item.reversal.replacementProofNumber && <p>{t("replacement")} · {item.reversal.replacementProofNumber}</p>}
      </div> : <p className="text-sm text-muted-foreground">{t(item.kind === "refund" ? "proofNote" : "noncash")}</p>}
      {!item.reversal && <div className="flex flex-wrap gap-2 print:hidden">
        {item.receiptPublicId && <Button variant="outline" className="min-h-11" asChild>
          <Link target="_blank" rel="noopener noreferrer" href={receiptPath(item.receiptPublicId)}>{t("openReceipt")}</Link>
        </Button>}
        <Button className="min-h-11" onClick={() => window.print()}><Printer aria-hidden />{t("print")}</Button>
      </div>}
      <style>{`@media print {
        body > :not(#customer-balance-proof), #customer-balance-proof > button { display:none !important; }
        #customer-balance-proof { position:static; width:100%; max-width:none; max-height:none; transform:none; translate:none;
          box-shadow:none; border:0; overflow:visible; }
      }`}</style>
    </DialogContent>
  </Dialog>;
}
