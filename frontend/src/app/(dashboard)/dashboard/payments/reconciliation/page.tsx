"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { ImportHistory } from "./import-history";
import { LedgerFilters, type Filters } from "./ledger-filters";
import ImportForm from "./import-form";
import MatchDialog from "./match-dialog";
import CorrectionDialog from "./correction-dialog";
import MatchHistory from "./match-history";
import RecordDialog from "./record-dialog";
import ExpenseDialog from "./expense-dialog";
import AllocationDialog from "./allocation-dialog";
import ReceiptDialog from "./receipt-dialog";
import PosDialog from "./pos-dialog";
import { settlementKey } from "./pos-attempt";
import { PosRecovery, usePendingSettlement } from "./pos-recovery";
import { PosFeeReview } from "./pos-fee-review";
import { QrisPending } from "./qris-pending";
import { base, money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

export default function ReconciliationPage() {
  const { business } = useAuth();
  return business && <Suspense fallback={null}><BusinessLedger key={business.id} /></Suspense>;
}

type Bank = { id: string; account: string; currencyCode: string; date: string };

function BusinessLedger() {
  const { business, user, role } = useAuth();
  const storageKey = role === "owner" && business && user ? settlementKey(business.id + ":" + user.id) : null;
  const pending = usePendingSettlement(storageKey);
  const t = useTranslations("bankReconciliation");
  const records = useTranslations("bankRecords");
  const split = useTranslations("bankAllocation");
  const correct = useTranslations("bankCorrection");
  const common = useTranslations("common");
  const payments = useTranslations("payments");
  const locale = useLocale();
  const [page, setPage] = useState(1);
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const params = useSearchParams();
  const [filters, setFilters] = useState<Filters>(() => {
    const initial: Filters = {};
    for (const field of ["accountId", "from", "to"] as const) {
      const value = params.get(field);
      if (value) initial[field] = value;
    }
    return initial;
  });
  const filtered = Object.keys(filters).length > 0;
  const [revision, setRevision] = useState(0);
  const [entry, setEntry] = useState<BankEntry | null>(null);
  const [correction, setCorrection] = useState<BankEntry | null>(null);
  const [record, setRecord] = useState<BankEntry | null>(null);
  const [expense, setExpense] = useState<BankEntry | null>(null);
  const [allocation, setAllocation] = useState<BankEntry | null>(null);
  const [receipts, setReceipts] = useState<BankEntry | null>(null);
  const [settlement, setSettlement] = useState<BankEntry | null>(null);
  const [notice, setNotice] = useState("");
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize), ...filters });
  if (onlyUnmatched) query.set("status", "unmatched");
  const result = useLedgerPage<BankEntry & { possibleDuplicate?: boolean }>(base + "?" + query, revision);
  const t2 = (id: string, en: string) => locale === "id" ? id : en;
  useEffect(() => {
    if (!pending && params.has("accountId")) document.getElementById("bank-ledger-title")?.scrollIntoView();
  }, [params, pending]);
  function applyFilters(next: Filters) {
    setFilters(next);
    setPage(1);
    setNotice("");
    if (!Object.keys(next).length) setOnlyUnmatched(false);
    // Keep amounts and free-text references out of browser history.
    const link = new URL(window.location.href);
    for (const field of ["accountId", "from", "to"] as const) {
      const value = next[field];
      if (value) link.searchParams.set(field, value);
      else link.searchParams.delete(field);
    }
    if (link.href !== window.location.href) window.history.replaceState(null, "", link);
  }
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
    setExpense(null);
    setAllocation(null);
    setReceipts(null);
    setSettlement(null);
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
    {pending && !settlement && !entry && !correction && !allocation && !receipts && !expense && !record && <PosRecovery
      key={pending.item && "action" in pending.item ? pending.item.localId : pending.item?.body.requestId ?? "damaged"}
      pending={pending} onDone={message => {
      matched(message);
      document.getElementById("bank-ledger-title")?.focus();
    }} />}
    {bankError && <p role="alert" className="text-sm text-destructive">{t("loadError")} <Button size="sm" variant="outline"
      onClick={refresh}>{common("refresh")}</Button></p>}
    <ImportForm banks={banks} accounts={[...new Set(result?.data.map(row => row.account))]} onImport={resetLedger} />
    {role === "owner" && <QrisPending revision={revision} initialOpen={params.get("review") === "qris"} find={next => {
      setOnlyUnmatched(true);
      applyFilters(next);
      document.getElementById("bank-ledger-title")?.focus();
    }} />}
    {role === "owner" && <PosFeeReview revision={revision} openEntry={next => {
      setOnlyUnmatched(false);
      applyFilters(next);
      document.getElementById("bank-ledger-title")?.focus();
    }} />}
    <ImportHistory accounts={banks ?? []} revision={revision} onChange={resetLedger} />
    <section className="space-y-3" aria-labelledby="bank-ledger-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="bank-ledger-title" tabIndex={-1} className="scroll-mt-20 text-lg font-semibold">{t("ledger")}</h2>
        <Button variant="outline" size="sm" onClick={refresh}>{common("refresh")}</Button>
      </div>
      <LedgerFilters banks={banks} filters={filters} apply={applyFilters} />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        {result?.unmatched !== undefined && <p aria-live="polite">{filtered
          ? t2(`${result.unmatched} mutasi belum dicocokkan dalam hasil filter.`, `${result.unmatched} unmatched in these results.`)
          : t("pendingCount", { count: result.unmatched })}</p>}
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={onlyUnmatched} className="size-4 accent-primary"
            onChange={event => { setOnlyUnmatched(event.target.checked); setPage(1); }} />{t("onlyUnmatched")}
        </label>
      </div>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {!result ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> :
        result.error ? <p role="alert" className="text-sm text-destructive">{t("loadError")}</p> :
        !result.total ? <p className="rounded-md border border-dashed p-5 text-sm text-muted-foreground">{filtered
          ? t2("Tidak ada mutasi yang sesuai. Coba ubah filter.", "No matching entries. Try changing the filters.")
          : t(onlyUnmatched ? "emptyPending" : "empty")}</p> :
        <div className="bk-paper divide-y text-card-foreground">
          {result.data.map(row => <section key={row.id} aria-label={row.reference}
            className="grid min-w-0 gap-3 p-4 wrap-anywhere lg:grid-cols-[minmax(0,1fr)_minmax(0,auto)] lg:gap-6 lg:px-6">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="bk-code break-all font-semibold">{row.reference}</h3>
                <Badge variant={row.status === "unmatched" ? "outline" : "secondary"}>{t(row.status)}</Badge>
                {row.possibleDuplicate && <Badge variant="outline" className="border-amber-400 text-amber-800 dark:text-amber-300">
                  {t2("Potensi duplikat", "Possible duplicate")}
                </Badge>}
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
                  <p className="bk-code break-all text-xs text-muted-foreground">{line.receiptNumber}</p>
                  {line.receiptPublicId && <CustomerDocumentLinks kind="receipt" publicId={line.receiptPublicId} />}
                </li>)}
              </ul>}
              <div><MatchHistory entry={row} /></div>
            </div>
            <fieldset disabled={!!pending}
              className="flex min-w-0 flex-wrap items-center justify-end gap-2 max-lg:border-t max-lg:border-dashed max-lg:pt-3 lg:flex-col lg:items-end">
              <span className={`bk-amount flex flex-wrap items-baseline justify-between gap-x-2 text-right text-lg font-semibold max-lg:w-full ${row.direction === "outgoing" ? "text-foreground" : "text-primary"}`}>
                <span className="text-sm font-medium text-muted-foreground">{t(row.direction === "outgoing" ? "outgoing" : "incoming")}</span>
                {money(row.amount, row, locale)}
              </span>
              {row.status === "unmatched" && row.direction !== "outgoing" && !row.allocations?.length &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setEntry(row); }}>{t("select")}</Button>}
              {row.version && row.direction === "incoming" && row.recordKind !== "receipts" && (row.status === "unmatched" || !!row.allocations?.length) &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setAllocation(row); }}>
                  {split(row.allocations?.length ? "correct" : "start")}
                </Button>}
              {role === "owner" && row.version && row.direction === "incoming" && (row.status === "unmatched" || row.recordKind === "receipts") &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setReceipts(row); }}>
                  {row.recordKind === "receipts" ? t2("Lepas tautan kuitansi", "Unlink receipts") : t2("Tautkan beberapa kuitansi", "Link multiple receipts")}
                </Button>}
              {role === "owner" && row.version && row.direction === "incoming" &&
                (row.status === "unmatched" || row.recordKind === "pos") &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setSettlement(row); }}>
                  {row.recordKind === "pos" ? t2("Lepas pencairan", "Unlink settlement") : t2("Tautkan struk kasir", "Link POS receipts")}
                </Button>}
              {row.version && !row.allocations?.length && row.recordKind !== "pos" && (row.status === "unmatched" || row.recordKind) &&
                <Button type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setRecord(row); }}>
                  {records(row.recordKind ? "unlink" : "select")}
                </Button>}
              {role === "owner" && row.version && row.direction === "outgoing" && row.status === "unmatched" &&
                <Button type="button" className="min-h-11" onClick={() => { setNotice(""); setExpense(row); }}>
                  {t2("Catat pengeluaran", "Record expense")}
                </Button>}
              {row.receiptPublicId && row.status === "matched" && <CustomerDocumentLinks publicId={row.receiptPublicId} kind="receipt" />}
              {row.status !== "unmatched" && row.direction !== "outgoing" && !row.recordKind && !row.allocations?.length && row.version &&
                <Button id={"bank-action-" + row.id} type="button" variant="outline" className="min-h-11" onClick={() => { setNotice(""); setCorrection(row); }}>{correct("title")}</Button>}
            </fieldset>
          </section>)}
        </div>}
      {result && <Pagination total={result.total} page={page} onPage={setPage} />}
    </section>
    {entry && <MatchDialog key={entry.id} entry={entry} onClose={() => setEntry(null)} onRefresh={refresh}
      onMatch={() => { setEntry(null); setRecord(entry); }}
      onStale={() => { setNotice(t("changed")); setEntry(null); refresh(); }}
      onMatched={existing => matched(t(existing ? "linked" : "posted"))} />}
    {expense && role === "owner" && <ExpenseDialog entry={expense} onClose={() => setExpense(null)}
      onMatch={() => { setExpense(null); setRecord(expense); }}
      onSaved={() => matched(t2("Pengeluaran dicatat dan mutasi dicocokkan.", "Expense recorded and statement entry matched."))}
      onReload={() => { setExpense(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {record && <RecordDialog entry={record} onClose={() => setRecord(null)}
      onSaved={() => matched(records(record.recordKind ? "unlinked" : "linked"))}
      onReload={() => { setRecord(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {storageKey && settlement && <PosDialog key={settlement.id} entry={settlement} storageKey={storageKey} onClose={() => setSettlement(null)}
      onSaved={() => matched(settlement.recordKind === "pos" ? t2("Tautan pencairan kasir dilepas.", "POS settlement unlinked.")
        : t2("Pencairan kasir ditautkan.", "POS settlement linked."))}
      onReload={() => { setSettlement(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {role === "owner" && receipts && <ReceiptDialog entry={receipts} onClose={() => setReceipts(null)}
      onSaved={() => matched(receipts.recordKind === "receipts" ? t2("Tautan kuitansi dilepas.", "Receipts unlinked.") : t2("Kuitansi ditautkan.", "Receipts linked."))}
      onReload={() => { setReceipts(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {allocation && <AllocationDialog entry={allocation} onClose={() => setAllocation(null)}
      onMatch={() => { setAllocation(null); setRecord(allocation); }}
      onSaved={cancelled => matched(split(cancelled ? "cancelled" : "saved"))}
      onReload={() => { setAllocation(null); setNotice(correct("checkLedger")); refresh(); }} />}
    {correction && <CorrectionDialog key={correction.id} entry={correction} onClose={() => setCorrection(null)}
      onSaved={() => { setNotice(correct("saved")); refresh(); }}
      onReload={() => { setCorrection(null); setNotice(correct("checkLedger")); refresh(); }} />}
  </div>;
}
