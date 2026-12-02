"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft, FileDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { authService } from "@/lib/auth";
import MatchDialog from "./match-dialog";
import { base, money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

const csvExample = "date,reference,description,amount,currency\r\n2026-12-01,TRX-1042,INV-1042,250000,IDR\r\n";

function ImportForm({ accounts, onImport }: { accounts: string[]; onImport: () => void }) {
  const t = useTranslations("bankReconciliation");
  const [account, setAccount] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ imported: number; duplicates: number } | null>(null);

  async function importFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !account.trim() || busy) return;
    setError("");
    setResult(null);
    setBusy(true);
    try {
      // The server bounds the decoded text to 60,000 characters.
      if (file.size > 240000) { setError(t("fileSize")); return; }
      let csv: string;
      try { csv = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
      catch { setError(t("fileEncoding")); return; }
      if (csv.length > 60000) { setError(t("fileSize")); return; }
      const response = await authService.fetchWithAuth(base + "/import", { method: "POST", body: JSON.stringify({ account: account.trim(), csv }) });
      if (response.status === 409) { setError(t("duplicateConflict")); return; }
      if (response.status === 413) { setError(t("fileSize")); return; }
      if (response.status === 400 || response.status === 422) {
        const details = await response.json().catch(() => ({}));
        const message = Array.isArray(details.message) ? details.message.join(" ") : details.message;
        setError([t("invalidCsv"), typeof message === "string" && message].filter(Boolean).join(" "));
        return;
      }
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      setResult(data);
      setFile(null);
      if (picker.current) picker.current.value = "";
      onImport();
    } catch { setError(t("importError")); }
    finally { setBusy(false); }
  }

  return <Card>
    <CardHeader><CardTitle>{t("importTitle")}</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <form onSubmit={importFile} className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 grow space-y-1.5 sm:basis-48">
          <Label htmlFor="bank-account">{t("account")}</Label>
          <Input id="bank-account" required maxLength={80} autoComplete="off" list="bank-account-options" value={account} onChange={e => setAccount(e.target.value)}
            aria-describedby="bank-account-hint" disabled={busy} placeholder={t("accountExample")} />
          <datalist id="bank-account-options">{accounts.map(name => <option key={name} value={name} />)}</datalist>
        </div>
        <div className="w-full min-w-0 space-y-1.5 sm:w-auto sm:flex-1 sm:basis-56">
          <Label htmlFor="statement-csv">{t("file")}</Label>
          <Input id="statement-csv" ref={picker} type="file" accept=".csv,text/csv" required disabled={busy}
            onChange={event => { setFile(event.target.files?.[0] ?? null); setResult(null); setError(""); }} />
        </div>
        <Button type="submit" disabled={!file || !account.trim() || busy}>{t(busy ? "importing" : "import")}</Button>
      </form>
      <p id="bank-account-hint" className="text-sm text-muted-foreground">{t("accountHint")}</p>
      <details className="text-sm">
        <summary className="cursor-pointer font-medium text-primary">{t("formatTitle")}</summary>
        <div className="mt-2 space-y-2">
          <p>{t("formatHint")}</p>
          <pre dir="ltr" className="overflow-x-auto rounded-md bg-muted px-3 py-2 text-xs">{csvExample.trim()}</pre>
          <Button variant="outline" size="sm" asChild><a href={"data:text/csv;charset=utf-8," + encodeURIComponent(csvExample)} download="billku-mutasi.csv">
            <FileDown />{t("download")}
          </a></Button>
        </div>
      </details>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {result && <p role="status" className="text-sm">{t("importResult", result)}</p>}
    </CardContent>
  </Card>;
}

export default function ReconciliationPage() {
  const t = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const payments = useTranslations("payments");
  const locale = useLocale();
  const [page, setPage] = useState(1);
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const [revision, setRevision] = useState(0);
  const [entry, setEntry] = useState<BankEntry | null>(null);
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
        <h2 id="bank-ledger-title" className="text-lg font-semibold">{t("ledger")}</h2>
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
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
              <span className="font-semibold tabular-nums">{money(row.amount, row, locale)}</span>
              {row.status === "unmatched" &&
                <Button type="button" variant="outline" size="sm" onClick={() => { setNotice(""); setEntry(row); }}>{t("select")}</Button>}
              {row.receiptPublicId && row.status === "matched" && <CustomerDocumentLinks publicId={row.receiptPublicId} kind="receipt" />}
            </div>
          </section>)}
        </div>}
      {result && <Pagination total={result.total} page={page} onPage={setPage} />}
    </section>
    {entry && <MatchDialog key={entry.id} entry={entry} onClose={() => setEntry(null)} onRefresh={refresh}
      onMatched={existing => { setNotice(t(existing ? "linked" : "posted")); setEntry(null); if (onlyUnmatched && result?.data.length === 1 && page > 1) setPage(page - 1); refresh(); }} />}
  </div>;
}
