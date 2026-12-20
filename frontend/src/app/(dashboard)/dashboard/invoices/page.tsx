"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Plus,
  Download,
  Search,
  FileText,
  Loader2,
  MoreHorizontal,
  Eye,
  Pencil,
  Trash2,
  Wallet,
  X,
  CheckCircle,
} from "lucide-react";
import { toast } from "sonner";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney, reportUnits, type MinorAmount } from "@/lib/money";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import {
  calendarDaysPastDue, changeInvoiceStatus, getInvoiceList, invoiceListHref, isInvoiceVersionConflict,
  payableStatuses, reportJakartaDay, type InvoiceListItem,
} from "@/lib/invoice-list";

function getStatusVariant(
  status: string
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "paid":
      return "default";
    case "sent":
      return "secondary";
    case "overdue":
      return "destructive";
    default:
      return "outline";
  }
}

export default function InvoicesPage() {
  return <Suspense><InvoiceArchive /></Suspense>;
}

function InvoiceArchive() {
  const { business } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const currency = params.get("currencyCode") || "";
  const initialSearch = params.get("q") || "";
  const requestedStatus = params.get("status") || "";
  const statusFilter = ["open", "overdue", "draft", "sent", "partial", "paid", "canceled"].includes(requestedStatus) ? requestedStatus : null;
  function select(code: string, search: string) {
    router.replace(invoiceListHref(statusFilter, code, search), { scroll: false });
  }
  return business ? <InvoiceList key={JSON.stringify([business.id, currency, initialSearch])}
    currency={currency} initialSearch={initialSearch} statusFilter={statusFilter} select={select} /> : null;
}

function InvoiceList({ currency, initialSearch, statusFilter, select }: {
  currency: string; initialSearch: string; statusFilter: string | null; select: (code: string, search: string) => void;
}) {
  const { role } = useAuth();
  const owner = role === "owner";
  const tl = useTranslations("billingLedger");
  const [report, setReport] = useState<ReportCurrency & { today: number }>();
  const formatCurrency = (value: MinorAmount) => formatMoney(value, report?.currencyCode, report?.currencyMinorUnit);
  const t = useTranslations("invoices");
  const formatter = useFormatter();
  const formatDate = (date: string) => formatter.dateTime(new Date(date), { dateStyle: "long", timeZone: "UTC" });
  const tDetail = useTranslations("invoiceDetail");
  const tEdit = useTranslations("invoiceEdit");
  const gateway = useTranslations("pendingGateway");
  const tc = useTranslations("common");
  const [invoices, setInvoices] = useState<InvoiceListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [statusWarning, setStatusWarning] = useState("");
  const [revision, setRevision] = useState(0);
  const [searchQuery, setSearchQuery] = useState(initialSearch);
  const [exporting, setExporting] = useState(false);
  const download = useRef<AbortController | null>(null);
  useEffect(() => () => { download.current?.abort(); }, [searchQuery, statusFilter, currency, revision]);
  const [stats, setStats] = useState({
    total: 0,
    totalAmount: "0",
    paid: 0,
    paidAmount: "0",
    unpaid: 0,
    unpaidAmount: 0,
    overdue: 0,
    overdueAmount: 0,
  });

  const STATUS_LABELS: Record<string, string> = {
    draft: t("statusDraft"),
    sent: t("statusSent"),
    paid: t("statusPaid"),
    overdue: t("statusOverdue"),
    canceled: t("statusCanceled"),
    partial: t("statusPartial"),
  };
  const statusFilterLabel = statusFilter === "open" ? t("unpaid") : STATUS_LABELS[statusFilter ?? ""] ?? "";
  const clearStatusHref = invoiceListHref(null, report?.currencyCode ?? currency, searchQuery);

  function loadData() {
    setLoading(true);
    setFailed(false);
    setRevision(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const query = currency ? "?" + new URLSearchParams({ currencyCode: currency }) : "";
        const [rows, receivablesRes] = await Promise.all([
          getInvoiceList([], signal),
          authService.fetchWithAuth("/receivables/summary" + query, { signal }),
        ]);
        if (!receivablesRes.ok) throw new Error("Failed to load receivables");
        const { data: receivables } = await receivablesRes.json();
        if (signal.aborted) return;
        setReport({ ...receivables, today: reportJakartaDay(receivablesRes) });
        const allInvoices = rows.filter(row => row.currencyCode === receivables.currencyCode);
        setInvoices(allInvoices);
        const paidInvoices = allInvoices.filter(invoice => invoice.status === "paid");
        const digits = receivables.currencyMinorUnit;
        const sumTotals = (list: InvoiceListItem[]) => list.reduce((total, invoice) =>
          total + reportUnits(invoice.total, invoice.currencyMinorUnit ?? digits, digits), BigInt(0)).toString();
        setStats({
          total: allInvoices.length,
          totalAmount: sumTotals(allInvoices),
          paid: paidInvoices.length,
          paidAmount: sumTotals(paidInvoices),
          unpaid: receivables.invoiceCount,
          unpaidAmount: receivables.totalOutstanding,
          overdue: receivables.overdueCount,
          overdueAmount: receivables.totalOverdue,
        });
      } catch (error) {
        if (signal.aborted) return;
        console.error("Failed to load data:", error);
        setFailed(true);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => controller.abort();
  }, [currency, revision]);

  function handleSearch(query: string) {
    setSearchQuery(query);
  }

  function isOpen(invoice: InvoiceListItem) {
    return !invoice.pendingPosting && (invoice.status === "sent" || invoice.status === "partial") && invoice.remaining > 0;
  }

  function daysOverdue(invoice: InvoiceListItem) {
    return report && isOpen(invoice) ? calendarDaysPastDue(invoice.dueDate, report.today) : 0;
  }

  const needle = searchQuery.trim().toLowerCase();
  const filteredInvoices = invoices.filter(invoice => {
    if (statusFilter === "overdue" && daysOverdue(invoice) <= 0) return false;
    if (statusFilter === "open" && !isOpen(invoice)) return false;
    if (statusFilter && statusFilter !== "overdue" && statusFilter !== "open" && invoice.status !== statusFilter) return false;
    return invoice.invoiceNumber.toLowerCase().includes(needle) || invoice.customer?.name?.toLowerCase().includes(needle);
  });
  if (statusFilter === "overdue") {
    filteredInvoices.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.invoiceNumber.localeCompare(b.invoiceNumber));
  }

  const pendingInExport = filteredInvoices.filter(invoice => invoice.pendingPosting).length;

  async function exportCsv() {
    if (!owner || !report || !filteredInvoices.length || download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setExporting(true);
    try {
      const query = new URLSearchParams({ currencyCode: report.currencyCode });
      if (statusFilter) query.set("status", statusFilter);
      if (needle) query.set("q", needle);
      const response = await authService.fetchWithAuth("/reports/export/invoices?" + query, {
        cache: "no-store", signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok || !response.headers.get("Content-Type")?.startsWith("text/csv")) throw new Error("CSV unavailable");
      const count = response.headers.get("X-Invoice-Count");
      const held = response.headers.get("X-Invoice-Pending-Count");
      if (count === null || held === null) throw new Error("Missing export counts");
      if (count !== String(filteredInvoices.length) || held !== String(pendingInExport)) {
        toast.error(t("csvChanged"));
        loadData();
        return;
      }
      const file = await response.blob();
      if (controller.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = `BillKu-${new Date(report.today * 86400000).toISOString().slice(0, 10)}-${report.currencyCode}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      if (!controller.signal.aborted) toast.error(t("csvFailed"));
    } finally {
      download.current = null;
      setExporting(false);
    }
  }

  async function handleDelete(invoice: InvoiceListItem) {
    if (!confirm(t("deleteConfirm", { number: invoice.invoiceNumber }))) return;

    try {
      const res = await authService.fetchWithAuth(`/invoices/${invoice.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed");
      }
      toast.success(t("deleteSuccess"));
      loadData();
    } catch (error) {
      console.error("Failed to delete invoice:", error);
      toast.error(t("deleteError"));
    }
  }

  async function settleZeroTotal(invoice: InvoiceListItem) {
    if (!owner || invoice.pendingPosting || Number(invoice.total) !== 0) return;
    try {
      setStatusWarning("");
      const res = await changeInvoiceStatus(invoice, "paid");
      if (!res || await isInvoiceVersionConflict(res)) {
        setStatusWarning(invoice.invoiceNumber + " · " + (res ? tEdit("issueConflict") : tDetail("failedLoadInvoice")));
        loadData();
        return;
      }
      if (!res.ok) throw new Error("Invoice status update failed");
      toast.success(t("markPaidSuccess"));
      loadData();
    } catch (error) {
      console.error("Failed to update invoice:", error);
      toast.error(t("markPaidError"));
    }
  }

  const summary = [
    { label: t("totalInvoice"), count: stats.total, amount: stats.totalAmount },
    { label: t("paid"), count: stats.paid, amount: stats.paidAmount },
    { label: t("unpaid"), count: stats.unpaid, amount: stats.unpaidAmount },
    { label: t("overdue"), count: stats.overdue, amount: stats.overdueAmount },
  ];

  return (
    <div className="@container min-w-0 space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        {owner && <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          <Button type="button" className="min-h-11 min-w-11 px-3" variant="outline" onClick={exportCsv}
            disabled={loading || failed || !filteredInvoices.length || exporting} aria-label={t("exportCsv")} title={t("exportCsv")}>
            {exporting ? <Loader2 aria-hidden className="motion-safe:animate-spin" /> : <Download aria-hidden />}
            <span className="hidden @lg:inline">{t("exportCsv")}</span>
          </Button>
          <Button asChild className="min-h-11">
            <Link href="/dashboard/invoices/new"><Plus aria-hidden />{t("createInvoice")}</Link>
          </Button>
        </div>}
      </header>

      {statusWarning && <p role="alert" className="wrap-anywhere border-l-2 border-destructive pl-3 text-sm font-medium">{statusWarning}</p>}
      {owner && !loading && !failed && pendingInExport > 0 && (
        <p role="status" className="border-l-2 border-amber-500 pl-3 text-sm">
          {t("csvPending", { count: pendingInExport })}{" "}
          <Link href="/dashboard/payments" className="font-medium underline underline-offset-4">{gateway("review")}</Link>
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-[1_1_13rem] @xl:max-w-sm">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label={t("searchPlaceholder")} placeholder={t("searchPlaceholder")}
            className="h-11 bg-card pl-9" value={searchQuery} onChange={e => handleSearch(e.target.value)} />
        </div>
        {report && <CurrencyPicker value={report.currencyCode} options={report.availableCurrencies} onChange={code => select(code, searchQuery)} />}
      </div>

      {!loading && !failed && <dl className="bk-paper grid grid-cols-2 gap-px overflow-hidden bg-border @xl:grid-cols-4">
        {summary.map(item => <div key={item.label} className="min-w-0 bg-card px-3 py-3 @xl:px-4 @xl:py-4">
          <dt className="text-[13px] text-muted-foreground">{item.label} ({item.count})</dt>
          <dd className="bk-amount mt-1 text-base font-semibold tracking-tight @xl:text-xl">{formatCurrency(item.amount)}</dd>
        </div>)}
      </dl>}

      {statusFilter && <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{statusFilterLabel}</Badge>
        <Link href={clearStatusHref} className="inline-flex min-h-11 items-center gap-1.5 rounded px-2 text-sm text-primary hover:underline focus-visible:outline-2">
          <X aria-hidden className="size-3.5" />{t("clearFilter")}
        </Link>
      </div>}

      {/* Table */}
      <Card className="gap-0 py-0 shadow-none">
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : failed ? (
            <div role="alert" className="space-y-3 p-6">
              <p>{t("loadError")}</p>
              <Button variant="outline" onClick={loadData}>{tc("tryAgain")}</Button>
            </div>
          ) : filteredInvoices.length === 0 && statusFilter === "overdue" && !searchQuery && report ? (
            <p role="status" className="p-6 text-center text-muted-foreground">{t("noOverdue", { currency: report.currencyCode })}</p>
          ) : filteredInvoices.length === 0 && (statusFilter || searchQuery) ? (
            <p className="p-6 text-center text-muted-foreground">{tc("noResults")}</p>
          ) : filteredInvoices.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <FileText className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">
                {t("noInvoices")}
              </h3>
              {owner && <><p className="text-muted-foreground">
                {t("createFirst")}
              </p>
              <Button asChild className="mt-4 min-h-11">
                <Link href="/dashboard/invoices/new"><Plus aria-hidden />{t("createInvoice")}</Link>
              </Button></>}
            </div>
          ) : (
            <Table role="table" aria-label={t("title")} className="block @4xl:table">
              <TableHeader className="sr-only @4xl:not-sr-only">
                <TableRow>
                  <TableHead>{t("invoiceNumber")}</TableHead>
                  <TableHead>{t("customer")}</TableHead>
                  <TableHead className="hidden @4xl:table-cell">{t("issueDate")}</TableHead>
                  <TableHead className="hidden @4xl:table-cell">{t("dueDate")}</TableHead>
                  <TableHead className="hidden text-right @4xl:table-cell">{tc("total")}</TableHead>
                  <TableHead className="text-right">{tl("remaining")}</TableHead>
                  <TableHead>{tc("status")}</TableHead>
                  <TableHead className={`w-[80px] @4xl:table-cell ${owner ? "" : "hidden"}`}>{tc("actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody role="rowgroup" className="block @4xl:table-row-group">
                {filteredInvoices.map(invoice => {
                  const lateDays = daysOverdue(invoice);
                  const canRecord = !invoice.pendingPosting && payableStatuses.includes(invoice.status) && invoice.remaining > 0;
                  const directPayment = canRecord && invoice.status !== "draft";
                  const canSettle = !invoice.pendingPosting && payableStatuses.includes(invoice.status) && Number(invoice.total) === 0;
                  const mobileMenu = invoice.status === "draft" || canSettle;
                  const paymentParams = new URLSearchParams({ invoiceId: invoice.id });
                  if (statusFilter === "overdue" && report) {
                    paymentParams.set("from", "overdue");
                    paymentParams.set("currencyCode", report.currencyCode);
                    if (searchQuery) paymentParams.set("q", searchQuery);
                  }
                  const paymentHref = "/dashboard/payments/new?" + paymentParams;
                  const invoiceLinkId = "invoice-link-" + invoice.id;
                  return (
                    <TableRow key={invoice.id} role="row"
                      className="grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-start gap-x-3 px-3 py-3 hover:bg-transparent @4xl:table-row @4xl:hover:bg-muted/50">
                      <TableCell role="cell" className="col-start-1 row-start-2 min-w-0 p-0 whitespace-normal @4xl:p-2">
                        <Link id={invoiceLinkId} className="bk-code inline-flex min-h-11 max-w-full items-center break-all rounded text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2"
                          href={`/dashboard/invoices/${invoice.id}`}>{invoice.invoiceNumber}</Link>
                      </TableCell>
                      <TableCell role="cell" className="col-start-1 row-start-1 min-w-0 break-words p-0 text-base font-semibold whitespace-normal @4xl:p-2 @4xl:text-sm @4xl:font-normal">
                        {invoice.customer?.name || "-"}
                      </TableCell>
                      <TableCell className="hidden @4xl:table-cell">
                        {formatDate(invoice.issueDate)}
                      </TableCell>
                      <TableCell className="hidden @4xl:table-cell">
                        {formatDate(invoice.dueDate)}
                      </TableCell>
                      <TableCell className="hidden text-right font-medium tabular-nums @4xl:table-cell">
                        {formatMoney(invoice.total, invoice.currencyCode, invoice.currencyMinorUnit)}
                      </TableCell>
                      <TableCell role="cell" className="col-start-2 row-span-2 row-start-1 min-w-0 p-0 text-right whitespace-normal @4xl:p-2">
                        {invoice.pendingPosting ? <span className="text-sm font-medium">{gateway("label")}</span> : <>
                          <span aria-hidden className="block text-xs text-muted-foreground @4xl:hidden">{tl("remaining")}</span>
                          <span className="break-words text-base font-semibold tabular-nums @4xl:text-sm">{formatMoney(invoice.remaining, invoice.currencyCode, invoice.currencyMinorUnit)}</span>
                        </>}
                      </TableCell>
                      <TableCell role="cell" className="col-span-2 row-start-3 p-0 @4xl:p-2">
                        <div className="flex flex-wrap items-center gap-2 @4xl:flex-col @4xl:items-start @4xl:gap-1">
                          <Badge variant={getStatusVariant(invoice.status)} className={invoice.status === "partial" ? "border-current/30 text-(--partial)" : undefined}>
                            {STATUS_LABELS[invoice.status] || invoice.status}
                          </Badge>
                          {!invoice.pendingPosting && lateDays > 0 &&
                            <span className="text-xs font-medium text-destructive">{t("lateDays", { days: lateDays })}</span>}
                          {lateDays === 0 && directPayment &&
                            <span className="text-xs text-muted-foreground @4xl:hidden">{t("dueOn", { date: formatDate(invoice.dueDate) })}</span>}
                        </div>
                      </TableCell>
                      <TableCell role="cell" className={`col-span-2 row-start-4 p-0 @4xl:table-cell @4xl:p-2 ${owner ? "" : "hidden"}`}>
                        <div className={`mt-2 flex-wrap items-center gap-2 @4xl:mt-0 @4xl:flex ${directPayment || mobileMenu ? "flex" : "hidden"}`}>
                          {owner && directPayment && <Button variant="secondary" asChild className="min-h-11 @4xl:hidden">
                            <Link href={paymentHref} aria-describedby={invoiceLinkId}>
                              <Wallet aria-hidden />{tDetail("recordPayment")}
                            </Link>
                          </Button>}
                          {owner ? <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" aria-label={tc("actions")} aria-describedby={invoiceLinkId}
                                className={`ml-auto size-11 @4xl:ml-0 @4xl:inline-flex ${mobileMenu ? "" : "hidden"}`}>
                                <MoreHorizontal aria-hidden />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem asChild>
                                <Link href={`/dashboard/invoices/${invoice.id}`}>
                                  <Eye className="mr-2 h-4 w-4" /> {t("view")}
                                </Link>
                              </DropdownMenuItem>
                              {invoice.status === "draft" && (
                                <DropdownMenuItem asChild>
                                  <Link
                                    href={`/dashboard/invoices/${invoice.id}/edit`}
                                  >
                                    <Pencil className="mr-2 h-4 w-4" /> {t("edit")}
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              {canSettle && (
                                <DropdownMenuItem onClick={() => settleZeroTotal(invoice)}>
                                  <CheckCircle className="mr-2 h-4 w-4" /> {t("markPaid")}
                                </DropdownMenuItem>
                              )}
                              {canRecord && (
                                <DropdownMenuItem asChild>
                                  <Link href={paymentHref}>
                                    <Wallet className="mr-2 h-4 w-4" /> {tDetail("recordPayment")}
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              {invoice.status === "draft" && (
                                <DropdownMenuItem
                                  className="text-destructive"
                                  onClick={() => handleDelete(invoice)}
                                >
                                  <Trash2 className="mr-2 h-4 w-4" /> {tc("delete")}
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu> : <Button variant="ghost" size="sm" asChild><Link href={`/dashboard/invoices/${invoice.id}`}>{t("view")}</Link></Button>}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
