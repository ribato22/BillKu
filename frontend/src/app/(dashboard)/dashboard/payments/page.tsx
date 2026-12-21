"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { AlertCircle, Calendar, CreditCard, Download, Landmark, Loader2, MoreHorizontal, Plus, Search, Undo2, Wallet } from "lucide-react";
import { PendingPaymentLinks } from "./payment-attempt";
import { ManualCorrectionFlow } from "./manual-correction-flow";
import { useAuth } from "@/components/auth-provider";
import { CancelPaymentDialog } from "@/components/cancel-payment-dialog";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { CurrencyPicker } from "@/components/report-currency";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/money";
import { jakartaDay, paymentHistoryCsv, readOfflineHistory, readServerHistory, summarizePayments, type HistoryPayment } from "@/lib/payment-history";
import { receiptDate } from "@/lib/receipts";
import { PendingGateway } from "./pending-gateway";
import { MidtransRecovery } from "./midtrans-recovery";

export default function PaymentsPage() {
  const t = useTranslations("payments");
  const tr = useTranslations("paymentReceipt");
  const tc = useTranslations("common");
  const reconciliation = useTranslations("bankReconciliation");
  const balance = useTranslations("customerBalances");
  const locale = useLocale();
  const { business, user, role } = useAuth();
  const owner = role === "owner";
  const [rows, setRows] = useState<HistoryPayment[]>([]);
  const [pendingRevision, setPendingRevision] = useState(0);
  const [source, setSource] = useState<"loading" | "online" | "offline" | "error">("loading");
  const [selectedCurrency, setCurrency] = useState("");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [cancelling, setCancelling] = useState<HistoryPayment | null>(null);
  const [correcting, setCorrecting] = useState<HistoryPayment | null>(null);
  const [correctionPending, setCorrectionPending] = useState(false);
  const activeRead = useRef<AbortController | null>(null);
  const serverRowsLoaded = useRef(false);

  const load = useCallback(async () => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    const online = navigator.onLine;
    if (!online && serverRowsLoaded.current) {
      setSource("offline");
      return;
    }
    setSource("loading");
    try {
      const result = online ? await readServerHistory(controller.signal) : await readOfflineHistory();
      if (controller.signal.aborted) return;
      setRows(result);
      serverRowsLoaded.current = online;
      setSource(online ? "online" : "offline");
    } catch {
      if (!controller.signal.aborted) setSource("error");
    }
  }, []);

  useEffect(() => {
    const initialRead = window.setTimeout(load, 0);
    window.addEventListener("online", load);
    window.addEventListener("offline", load);
    return () => {
      window.clearTimeout(initialRead);
      activeRead.current?.abort();
      window.removeEventListener("online", load);
      window.removeEventListener("offline", load);
    };
  }, [load]);

  const currencies = [...new Set(rows.map(row => row.currencyCode))].sort();
  const currency = currencies.includes(selectedCurrency) ? selectedCurrency : currencies.includes("IDR") ? "IDR" : currencies[0] ?? "IDR";
  const currencyRows = rows.filter(row => row.currencyCode === currency);
  const month = jakartaDay.format(new Date()).slice(0, 7);
  const monthly = currencyRows.filter(row => jakartaDay.format(new Date(row.date)).startsWith(month));
  const invalidRange = Boolean(from && to && from > to);
  const query = search.trim().toLocaleLowerCase(locale);
  const filtered = currencyRows.filter(row => {
    const day = jakartaDay.format(new Date(row.date));
    return (!from || day >= from) && (!to || day <= to) &&
      [row.invoiceNumber, row.customerName].some(value => value.toLocaleLowerCase(locale).includes(query));
  });
  const filtersUsed = Boolean(query || from || to);
  const ready = source === "online" || source === "offline";
  const cell = "min-w-0 whitespace-normal p-0 md:p-2";
  function resetFilters() { setSearch(""); setFrom(""); setTo(""); }

  function downloadFiltered() {
    const csv = paymentHistoryCsv(filtered, {
      headers: [t("csvDate"), t("invoiceNumber"), tc("customer"), t("method"), t("csvCurrency"), tc("amount"), tc("status"), t("csvReceived")],
      method: row => row.fromCustomerBalance ? balance("method") : tr("methods." + row.method), active: tc("active"), cancelled: t("cancelled"),
    });
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = ["billku-payments", currency, jakartaDay.format(new Date()), ...(source === "offline" ? ["offline"] : [])].join("-") + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <div className="min-w-0 space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      {owner && <div className="flex flex-wrap gap-2">
        <Button variant="outline" asChild><Link href="/dashboard/payments/customer-balances"><Wallet />{balance("title")}</Link></Button>
        <Button variant="outline" asChild><Link href="/dashboard/payments/reconciliation"><Landmark />{reconciliation("title")}</Link></Button>
        <Button asChild><Link href="/dashboard/payments/new"><Plus />{t("addPayment")}</Link></Button>
      </div>}
    </header>
    {owner && <>
      {business && user && <ManualCorrectionFlow key={business.id + ":" + user.id} scope={business.id + ":" + user.id}
        payment={correcting} close={() => setCorrecting(null)} refresh={load} block={setCorrectionPending} />}
      <PendingPaymentLinks />
      <PendingGateway key={pendingRevision} onPosted={load} />
      <MidtransRecovery onPaid={pending => {
        if (pending) setPendingRevision(value => value + 1);
        void load();
      }} />
    </>}

    {source === "loading" && <p role="status" className="flex items-center gap-2 py-8"><Loader2 className="size-4 animate-spin" />{tc("loading")}</p>}
    {source === "error" && <Card className="gap-3 p-5">
      <p role="alert" className="flex items-center gap-2 font-medium"><AlertCircle className="size-4" />{t("loadError")}</p>
      <Button variant="outline" className="w-fit" onClick={load}>{tc("tryAgain")}</Button>
    </Card>}
    {ready && <>
      {source === "offline" && <p role="status" className="rounded-md border p-3 text-sm">{t("offlineHistory")}</p>}
      {currencies.length > 1 && <CurrencyPicker value={currency} options={currencies} onChange={setCurrency} />}
      {rows.length > 0 && <section aria-label={t("totals")} className="bk-paper bk-summary grid grid-cols-2 gap-px overflow-hidden">
        {[{ label: t("totalPayments"), records: currencyRows, Icon: CreditCard }, { label: t("thisMonth"), records: monthly, Icon: Calendar }].map(({ label, records, Icon }) => {
          const { count, total, average } = summarizePayments(records, currency);
          return <Card key={label} className="min-w-0 gap-1 px-3 first:bg-accent sm:px-5">
            <h2 className="flex items-center gap-2 text-sm text-muted-foreground"><Icon className="hidden size-4 sm:block" />{label}</h2>
            <p className="bk-amount wrap-anywhere text-lg font-semibold tracking-tight sm:text-2xl">{total}</p>
            <p className="text-xs text-muted-foreground">{t("count", { count })}</p>
            {average !== null && <p className="hidden wrap-anywhere text-xs text-muted-foreground tabular-nums sm:block">{t("average")} · {average}</p>}
          </Card>;
        })}
      </section>}

      {rows.length > 0 && <section className="grid min-w-0 grid-cols-2 items-end gap-3 md:grid-cols-[minmax(14rem,1fr)_auto_auto_auto]" aria-label={tc("filter")}>
        <label className="col-span-2 min-w-0 space-y-1 text-sm md:col-span-1">
          <span>{tc("search")}</span>
          <span className="relative block"><Search className="absolute left-3 top-3 size-4 text-muted-foreground" aria-hidden />
            <Input value={search} onChange={e => setSearch(e.target.value)} className="min-h-10 pl-9" placeholder={t("searchPlaceholder")} />
          </span>
        </label>
        <label className="min-w-0 space-y-1 text-sm">{t("fromDate")}<Input type="date" className="w-full min-w-0" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} /></label>
        <label className="min-w-0 space-y-1 text-sm">{t("toDate")}<Input type="date" className="w-full min-w-0" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} /></label>
        {filtersUsed && <Button variant="ghost" className="col-span-2 justify-self-start md:col-span-1" onClick={resetFilters}>{t("clearFilters")}</Button>}
      </section>}

      {rows.length > 0 && !invalidRange && <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <div>
          <p className="text-sm text-muted-foreground">{t("filteredTotal")}</p>
          <output aria-label={t("filteredTotal")} className="bk-amount wrap-anywhere text-lg font-semibold text-primary">{summarizePayments(filtered, currency).total}</output>
        </div>
        <Button type="button" variant="outline" disabled={!filtered.length} onClick={downloadFiltered}>
          <Download aria-hidden />{t(source === "offline" ? "downloadLocalCsv" : "downloadCsv")}
        </Button>
      </div>}
      {invalidRange ? <p role="alert" className="text-sm text-destructive">{t("dateRangeError")}</p> :
        filtered.length === 0 ? <Card className="items-center gap-2 px-4 py-8 text-center">
          <CreditCard className="size-6 text-muted-foreground" aria-hidden />
          <h2 className="font-semibold">{filtersUsed ? tc("noResults") : source === "offline" ? t("noLocalPayments") : t("noPayments")}</h2>
          {filtersUsed ? <p className="text-sm text-muted-foreground">{t("adjustFilters")}</p> :
            source === "online" && owner && <Button variant="link" asChild><Link href="/dashboard/payments/new">{t("addFirst")}</Link></Button>}
        </Card> : <Table className="block w-full md:table">
          <TableHeader className="sr-only md:not-sr-only md:table-header-group [&_th:nth-child(4)]:text-right [&_th:last-child]:text-right">
            <TableRow>{[tc("invoice"), t("paymentDate"), t("method"), tc("amount"), tr("column"), tc("actions")].map(label => <TableHead key={label}>{label}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody className="grid gap-3 md:table-row-group">
            {filtered.map(row => {
              const cancelled = row.status === "cancelled";
              return <TableRow key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-start gap-2 rounded-sm border bg-card p-3 wrap-anywhere md:table-row md:rounded-none md:border-x-0 md:border-t-0 md:bg-transparent md:p-0">
                <TableCell className={cell + " order-1 break-words"}>
                  {row.customerName && <p className="font-medium">{row.customerName}</p>}
                  <Link href={"/dashboard/invoices/" + encodeURIComponent(row.invoiceId)} className="bk-code text-primary hover:underline">{row.invoiceNumber || t("viewInvoice")}</Link>
                  {row.note && <p className="mt-1 break-all text-xs text-muted-foreground">{row.note}</p>}
                  {cancelled && <div className="mt-2 space-y-1 text-xs">
                    <Badge variant="secondary">{t("cancelled")}</Badge>
                    {row.cancelledAt && <p className="break-words text-muted-foreground">{t("cancelledDetails", { actor: row.cancelledBy ?? "—", at: new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }).format(new Date(row.cancelledAt)) })}</p>}
                    {row.cancellationReason && <p className="break-all">{row.cancellationReason}</p>}
                    {row.correctedTo && <p className="wrap-anywhere">
                      {locale === "id" ? "Pengganti" : "Replacement"} · {row.correctedTo.invoiceNumber} · {row.correctedTo.receiptNumber}
                    </p>}
                  </div>}
                </TableCell>
                <TableCell className={cell + " order-3 text-xs text-muted-foreground md:text-sm"}>{receiptDate(row.date, locale)}</TableCell>
                <TableCell className={cell + " order-4 text-right text-xs md:text-left md:text-sm"}>{row.fromCustomerBalance ? balance("method") : tr("methods." + row.method)}</TableCell>
                <TableCell className={cell + " bk-amount order-2 text-right font-semibold" + (cancelled ? " text-muted-foreground line-through" : "")}>
                  {formatMoney(row.amount, row.currencyCode, row.currencyMinorUnit)}
                </TableCell>
                <TableCell className={cell + " order-5 col-span-2 md:max-w-80"}>
                  {row.receiptPublicId && <CustomerDocumentLinks kind="receiptHistory" receipt={{ publicId: row.receiptPublicId, invoiceNumber: row.invoiceNumber, date: row.date, cancelled }} />}
                </TableCell>
                <TableCell className={cell + " order-6 col-span-2 md:text-right"}>
                  {owner && !cancelled && !row.gatewayLinkId && !row.fromCustomerBalance && row.canCancel !== false && source === "online" && <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="sm" aria-label={tc("actions") + " · " + row.invoiceNumber}>
                      <MoreHorizontal /> <span className="md:hidden">{tc("actions")}</span>
                    </Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                    {row.canCorrect && <DropdownMenuItem className="min-h-11" disabled={correctionPending} onSelect={() => setCorrecting(row)}>
                      {locale === "id" ? "Koreksi pembayaran" : "Correct payment"}
                    </DropdownMenuItem>}
                    <DropdownMenuItem disabled={correctionPending} onSelect={() => setCancelling(row)} className="min-h-11 text-destructive">
                      <Undo2 />{t("cancelPayment")}
                    </DropdownMenuItem></DropdownMenuContent>
                  </DropdownMenu>}
                </TableCell>
              </TableRow>;
            })}
          </TableBody>
        </Table>}
    </>}
    {cancelling && <CancelPaymentDialog payment={cancelling} online={source === "online"} onClose={() => setCancelling(null)}
      onSaved={() => { serverRowsLoaded.current = false; setCancelling(null); void load(); }} />}
  </div>;
}
