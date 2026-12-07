"use client";

import { useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import ImportForm from "./import-form";
import MatchDialog from "./match-dialog";
import CorrectionDialog from "./correction-dialog";
import MatchHistory from "./match-history";
import { base, money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

export default function ReconciliationPage() {
  const t = useTranslations("bankReconciliation");
  const correct = useTranslations("bankCorrection");
  const common = useTranslations("common");
  const payments = useTranslations("payments");
  const locale = useLocale();
  const [page, setPage] = useState(1);
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const [revision, setRevision] = useState(0);
  const [entry, setEntry] = useState<BankEntry | null>(null);
  const [correction, setCorrection] = useState<BankEntry | null>(null);
  const [notice, setNotice] = useState("");
  const result = useLedgerPage<BankEntry>(base + "?page=" + page + "&pageSize=" + pageSize + (onlyUnmatched ? "&status=unmatched" : ""), revision);
  const refresh = () => setRevision(v => v + 1);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });

  return <div className="mx-auto w-full max-w-5xl space-y-6">
    <header className="space-y-2">
      <Link className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline" href="/dashboard/payments"><ArrowLeft className="size-4" />{payments("title")}</Link>
      <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
      <p className="text-muted-foreground">{t("subtitle")}</p>
    </header>
    <ImportForm accounts={[...new Set(result?.data.map(row => row.account))]} onImport={() => { setNotice(""); setPage(1); refresh(); }} />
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
              {row.invoiceId && <Link className="break-words text-sm font-medium text-primary underline" href={"/dashboard/invoices/" + encodeURIComponent(row.invoiceId)}>{row.invoiceNumber ?? t("viewInvoice")}</Link>}
              <div><MatchHistory entry={row} /></div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
              <span className="font-semibold tabular-nums">{money(row.amount, row, locale)}</span>
              {row.status === "unmatched" &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" size="sm" onClick={() => { setNotice(""); setEntry(row); }}>{t("select")}</Button>}
              {row.receiptPublicId && row.status === "matched" && <CustomerDocumentLinks publicId={row.receiptPublicId} kind="receipt" />}
              {row.status !== "unmatched" && row.version &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setCorrection(row); }}>{correct("title")}</Button>}
            </div>
          </section>)}
        </div>}
      {result && <Pagination total={result.total} page={page} onPage={setPage} />}
    </section>
    {entry && <MatchDialog key={entry.id} entry={entry} onClose={() => setEntry(null)} onRefresh={refresh}
      onStale={() => { setNotice(t("changed")); setEntry(null); refresh(); }}
      onMatched={existing => { setNotice(t(existing ? "linked" : "posted")); setEntry(null); if (onlyUnmatched && result?.data.length === 1 && page > 1) setPage(page - 1); refresh(); }} />}
    {correction && <CorrectionDialog key={correction.id} entry={correction} onClose={() => setCorrection(null)}
      onSaved={() => { setNotice(correct("saved")); refresh(); }}
      onReload={() => { setCorrection(null); setNotice(correct("checkLedger")); refresh(); }} />}
  </div>;
}
