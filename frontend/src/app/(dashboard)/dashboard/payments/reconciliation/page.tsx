"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { ImportHistory } from "./import-history";
import ImportForm from "./import-form";
import MatchDialog from "./match-dialog";
import CorrectionDialog from "./correction-dialog";
import MatchHistory from "./match-history";
import RecordDialog from "./record-dialog";
import AllocationDialog from "./allocation-dialog";
import { base, money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

export default function ReconciliationPage() {
  const { business } = useAuth();
  return business && <BusinessLedger key={business.id} />;
}

type Bank = { id: string; account: string; currencyCode: string; date: string };

function BusinessLedger() {
  const t = useTranslations("bankReconciliation");
  const records = useTranslations("bankRecords");
  const split = useTranslations("bankAllocation");
  const correct = useTranslations("bankCorrection");
  const common = useTranslations("common");
  const payments = useTranslations("payments");
  const locale = useLocale();
  const [page, setPage] = useState(1);
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const [revision, setRevision] = useState(0);
  const [entry, setEntry] = useState<BankEntry | null>(null);
  const [correction, setCorrection] = useState<BankEntry | null>(null);
  const [record, setRecord] = useState<BankEntry | null>(null);
  const [allocation, setAllocation] = useState<BankEntry | null>(null);
  const [notice, setNotice] = useState("");
  const result = useLedgerPage<BankEntry>(base + "?page=" + page + "&pageSize=" + pageSize + (onlyUnmatched ? "&status=unmatched" : ""), revision);
  const refresh = () => setRevision(v => v + 1);
  const [banks, setBanks] = useState<Bank[] | null>(null);
  const [bankError, setBankError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const res = await authService.fetchWithAuth(base + "/accounts", { signal: controller.signal, cache: "no-store" });
      if (!res.ok) throw Error();
      const { data } = await res.json();
      if (!Array.isArray(data)) throw Error();
      if (!controller.signal.aborted) { setBanks(data); setBankError(false); }
    }
    void load().catch(() => { if (!controller.signal.aborted) setBankError(true); });
    return () => controller.abort();
  }, [revision]);
  function resetLedger() {
    setNotice("");
    setPage(1);
    refresh();
  }
  function matched(message: string) {
    setNotice(message);
    setEntry(null);
    setRecord(null);
    setAllocation(null);
    if (onlyUnmatched && result?.data.length === 1 && page > 1) setPage(page - 1);
    refresh();
  }
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });

  return <div className="mx-auto w-full max-w-5xl space-y-6">
    <header className="space-y-2">
      <Link className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline" href="/dashboard/payments"><ArrowLeft className="size-4" />{payments("title")}</Link>
      <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
      <p className="text-muted-foreground">{t("subtitle")}</p>
    </header>
    {bankError && <p role="alert" className="text-sm text-destructive">{t("loadError")} <Button size="sm" variant="outline"
      onClick={refresh}>{common("refresh")}</Button></p>}
    <ImportForm banks={banks} accounts={[...new Set(result?.data.map(row => row.account))]} onImport={resetLedger} />
    <ImportHistory accounts={banks ?? []} revision={revision} onChange={resetLedger} />
    <section className="space-y-3" aria-labelledby="bank-ledger-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="bank-ledger-title" tabIndex={-1} className="text-lg font-semibold">{t("ledger")}</h2>
        <Button variant="outline" size="sm" onClick={refresh}>{common("refresh")}</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        {result?.unmatched !== undefined && <p>{t("pendingCount", { count: result.unmatched })}</p>}
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={onlyUnmatched} className="size-4 accent-primary"
            onChange={event => { setOnlyUnmatched(event.target.checked); setPage(1); }} />{t("onlyUnmatched")}
        </label>
      </div>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {!result ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> :
        result.error ? <p role="alert" className="text-sm text-destructive">{t("loadError")}</p> :
        !result.total ? <p className="rounded-md border border-dashed p-5 text-sm text-muted-foreground">{t(onlyUnmatched ? "emptyPending" : "empty")}</p> :
        <div className="divide-y rounded-lg border bg-card text-card-foreground">
          {result.data.map(row => <section key={row.id} aria-label={row.reference}
            className="grid min-w-0 gap-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="break-all font-medium">{row.reference}</h3>
                <Badge variant={row.status === "unmatched" ? "outline" : "secondary"}>{t(row.status)}</Badge>
              </div>
              <p className="break-words text-sm text-muted-foreground">{row.account} · <time dateTime={row.date}>{dates.format(new Date(row.date))}</time></p>
              {row.description && <p className="break-words text-sm">{row.description}</p>}
              {row.recordKind && <p className="break-words text-sm font-medium">
                {records(row.recordKind)}{row.recordLabel && " · " + row.recordLabel}
              </p>}
              {row.invoiceId && <Link className="break-words text-sm font-medium text-primary underline" href={"/dashboard/invoices/" + encodeURIComponent(row.invoiceId)}>{row.invoiceNumber ?? t("viewInvoice")}</Link>}
              {!!row.allocations?.length && <ul aria-label={split("applied")} className="divide-y text-sm">
                {row.allocations.map(line => <li key={line.invoiceId} className="min-w-0 space-y-1 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-x-2 font-medium">
                    <Link className="break-all text-primary underline" href={"/dashboard/invoices/" + encodeURIComponent(line.invoiceId)}>{line.invoiceNumber}</Link>
                    <span className="tabular-nums">{money(line.amount, row, locale)}</span>
                  </div>
                  {!!line.excess && <p className="break-words text-xs tabular-nums">
                    {locale === "id" ? "Untuk faktur" : "Applied to invoice"} {money(line.amount - line.excess, row, locale)}
                    {" · "}{locale === "id" ? "Saldo pelanggan" : "Customer credit"} {money(line.excess, row, locale)}
                  </p>}
                  <p className="break-all text-xs text-muted-foreground">{line.receiptNumber}</p>
                  {line.receiptPublicId && <CustomerDocumentLinks kind="receipt" publicId={line.receiptPublicId} />}
                </li>)}
              </ul>}
              <div><MatchHistory entry={row} /></div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
              <span className="flex flex-wrap items-center gap-x-2 font-semibold tabular-nums">
                <span className="text-sm font-medium text-muted-foreground">{t(row.direction === "outgoing" ? "outgoing" : "incoming")}</span>
                {money(row.amount, row, locale)}
              </span>
              {row.status === "unmatched" && row.direction !== "outgoing" && !row.allocations?.length &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setEntry(row); }}>{t("select")}</Button>}
              {row.version && row.direction === "incoming" && (row.status === "unmatched" || !!row.allocations?.length) &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setAllocation(row); }}>
                  {split(row.allocations?.length ? "correct" : "start")}
                </Button>}
              {row.version && !row.allocations?.length && (row.status === "unmatched" || row.recordKind) &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setRecord(row); }}>
                  {records(row.recordKind ? "unlink" : "select")}
                </Button>}
              {row.receiptPublicId && row.status === "matched" && <CustomerDocumentLinks publicId={row.receiptPublicId} kind="receipt" />}
              {row.status !== "unmatched" && row.direction !== "outgoing" && !row.recordKind && !row.allocations?.length && row.version &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setCorrection(row); }}>{correct("title")}</Button>}
            </div>
          </section>)}
        </div>}
      {result && <Pagination total={result.total} page={page} onPage={setPage} />}
    </section>
    {entry && <MatchDialog key={entry.id} entry={entry} onClose={() => setEntry(null)} onRefresh={refresh}
      onStale={() => { setNotice(t("changed")); setEntry(null); refresh(); }}
      onMatched={existing => matched(t(existing ? "linked" : "posted"))} />}
    {record && <RecordDialog entry={record} onClose={() => setRecord(null)}
      onSaved={() => matched(records(record.recordKind ? "unlinked" : "linked"))}
      onReload={() => { setRecord(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {allocation && <AllocationDialog entry={allocation} onClose={() => setAllocation(null)}
      onSaved={cancelled => matched(split(cancelled ? "cancelled" : "saved"))}
      onReload={() => { setAllocation(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {correction && <CorrectionDialog key={correction.id} entry={correction} onClose={() => setCorrection(null)}
      onSaved={() => { setNotice(correct("saved")); refresh(); }}
      onReload={() => { setCorrection(null); setNotice(correct("checkLedger")); refresh(); }} />}
  </div>;
}
