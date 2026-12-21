"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { ArrowRight, FilePlus2, Plus, RefreshCw, Wallet } from "lucide-react";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { calendarDaysPastDue, invoiceListHref, reportJakartaDay } from "@/lib/invoice-list";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { PendingGateway } from "./payments/pending-gateway";
import { CostAlerts } from "./products/cost-review";
import { LegacyReceipts } from "./reports/pos-summary";
import { TransactionReview } from "./transaction-review/transaction-review";
import { ReminderRecovery } from "./reminder-recovery";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";

// Types
interface DashboardData extends ReportCurrency {
  legacyPosCount?: number;
  posCount?: number;
  invoices: {
    total: number;
    draft: number;
    sent: number;
    partial: number;
    paid: number;
    overdue: number;
  };
  revenue: {
    posThisMonth?: MinorAmount;
    total: MinorAmount;
    thisMonth: MinorAmount;
    outstanding: MinorAmount;
  };
  customers: {
    total: number;
  };
}

interface ChartData extends ReportCurrency {
  monthlyRevenue: {
    month: string;
    revenue: MinorAmount;
    invoiceCount: number;
    paidCount: number;
  }[];
  statusDistribution: {
    draft: number;
    sent: number;
    partial: number;
    paid: number;
  };
  topDebtors: {
    id: string;
    name: string;
    total: MinorAmount;
  }[];
}

interface RecentInvoice {
  pendingPosting?: boolean;
  id: string;
  invoiceNumber: string;
  customer: string;
  total: MinorAmount;
  remaining: MinorAmount;
  currencyCode: string;
  currencyMinorUnit: number;
  status: string;
  dueDate: string;
}

const STATUS_COLORS: Record<string, string> = {
  draft: "var(--muted-foreground)", sent: "var(--chart-4)", partial: "var(--chart-2)", paid: "var(--primary)",
};

function getStatusColor(status: string) {
  switch (status) {
    case "paid":
      return "text-primary";
    case "sent":
      return "text-sky-800 dark:text-sky-300";
    case "partial":
      return "text-(--partial)";
    case "overdue":
      return "text-destructive";
    default:
      return "text-muted-foreground";
  }
}

export default function DashboardPage() {
  return <Suspense><DashboardCurrency /></Suspense>;
}

function DashboardCurrency() {
  const router = useRouter();
  const currency = useSearchParams().get("currencyCode") || "";
  function setCurrency(code: string) {
    router.replace("/dashboard?" + new URLSearchParams({ currencyCode: code }), { scroll: false });
  }
  return <Report key={currency} currency={currency} setCurrency={setCurrency} />;
}

function Report({ currency, setCurrency }: { currency: string; setCurrency: (code: string) => void }) {
  const t = useTranslations("dashboard");
  const locale = useLocale();
  const invoiceLabels = useTranslations("invoices");
  const receipt = useTranslations("paymentReceipt");
  const detail = useTranslations("invoiceDetail");
  const gateway = useTranslations("pendingGateway");
  const tc = useTranslations("common");
  const { business, user, role, isAuthenticated, isLoading: authLoading } = useAuth();
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [chartData, setChartData] = useState<ChartData | null>(null);
  const [recentInvoices, setRecentInvoices] = useState<RecentInvoice[]>([]);
  const [today, setToday] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [revision, setRevision] = useState(0);
  const STATUS_LABELS: Record<string, string> = {
    draft: t("statusDraft"),
    sent: t("statusSent"),
    partial: t("statusPartial"),
    paid: t("statusPaid"),
    canceled: t("statusCanceled"),
  };

  useEffect(() => {
    if (authLoading || !isAuthenticated) return;
    const controller = new AbortController();
    async function read() {
      try {
        const currencyQuery = currency ? new URLSearchParams({ currencyCode: currency }).toString() : "";
        const routes = [
          "/reports/dashboard" + (currencyQuery ? "?" + currencyQuery : ""),
          "/reports/chart-data?months=6" + (currencyQuery ? "&" + currencyQuery : ""),
          "/reports/recent-invoices?limit=5" + (currencyQuery ? "&" + currencyQuery : ""),
        ];
        const responses = await Promise.all(routes.map(route => authService.fetchWithAuth(route, { signal: controller.signal })));
        if (!responses.every(response => response.ok)) throw new Error();
        const [summary, charts, recent] = await Promise.all(responses.map(r => r.json()));
        if (summary.data.currencyCode !== charts.data.currencyCode) throw new Error();
        if (!controller.signal.aborted) {
          setDashboard(summary.data);
          setChartData(charts.data);
          setRecentInvoices(recent.data);
          setToday(reportJakartaDay(responses[0]));
        }
      } catch {
        if (!controller.signal.aborted) setError(t("loadError"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => controller.abort();
  }, [authLoading, currency, isAuthenticated, revision, t]);

  function refresh() {
    setError(null);
    setLoading(true);
    setRevision(value => value + 1);
  }

  const review = role === "owner" && business && user && <>
    <TransactionReview key={business.id + ":" + user.id} />
    <CostAlerts key={"cost:" + business.id + ":" + user.id} />
  </>;
  if (loading) {
    return <div role="status" className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
      <RefreshCw aria-hidden className="size-4 motion-safe:animate-spin" />{tc("loading")}
    </div>;
  }
  if (error || !dashboard || !chartData) {
    return <>{review}<div className="flex h-64 flex-col items-center justify-center gap-4">
      <p role="alert" className="text-destructive">{error || t("loadError")}</p>
      <Button variant="outline" onClick={refresh}>{tc("tryAgain")}</Button>
    </div></>;
  }

  const formatFullCurrency = (value: MinorAmount) => formatMoney(value, dashboard.currencyCode, dashboard.currencyMinorUnit);
  const chartMoney = (value: MinorAmount) => formatMoney(value, chartData.currencyCode, chartData.currencyMinorUnit);
  const chartAxis = new Intl.NumberFormat("id-ID", { style: "currency", currency: chartData.currencyCode, notation: "compact", maximumFractionDigits: 1 });
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
  const monthly = chartData.monthlyRevenue.map(row => ({ ...row, plotted: Number(row.revenue) }));
  const hasInvoices = dashboard.invoices.total > 0;
  const hasSales = hasInvoices || !!dashboard.posCount;
  const firstInvoice = dashboard.customers.total === 0 && (!currency || dashboard.currencyCode === business?.defaultCurrencyCode);
  const columns = "grid grid-cols-2 gap-x-3 @4xl:grid-cols-[1.45fr_1fr_1fr_1.15fr_1.15fr]";
  const row = role === "owner" ? "grid items-center gap-x-3 @4xl:grid-cols-[minmax(0,1fr)_11rem] print:grid-cols-1" : "";
  const statuses = Object.entries(chartData.statusDistribution);
  const maxStatus = Math.max(1, ...statuses.map(([, count]) => count));

  return (
    <div className="bk-paper @container mx-auto max-w-6xl space-y-5 px-4 py-5 sm:space-y-6 sm:p-7 xl:p-9">
      <header className="bx-enter flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center justify-between gap-3 @max-2xl:w-full">
          <h1 className="bk-title">{t("overviewTitle")}</h1>
          <Button variant="ghost" size="icon" className="size-11 text-muted-foreground print:hidden" aria-label={tc("refresh")} title={tc("refresh")} onClick={refresh}>
            <RefreshCw aria-hidden />
          </Button>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-2 @max-2xl:w-full @max-xs:[&_label]:flex-col @max-xs:[&_label]:items-start @max-xs:[&_label]:gap-1 [&_select]:min-h-11">
          <CurrencyPicker value={dashboard.currencyCode} options={dashboard.availableCurrencies} onChange={setCurrency} />
          {hasSales && <Button asChild className="min-h-11 print:hidden"><Link href="/dashboard/invoices/new"><Plus aria-hidden />{t("newInvoice")}</Link></Button>}
        </div>
      </header>
      {role === "owner" && <PendingGateway />}
      {review}
      {role === "owner" && <ReminderRecovery />}

      <LegacyReceipts count={dashboard.legacyPosCount} />
      {!hasSales && <section className="bx-enter-late flex flex-wrap items-center justify-between gap-4 border-y border-primary/25 bg-secondary/50 p-4 sm:p-6" aria-labelledby="empty-ledger">
        <div className="flex min-w-0 items-start gap-4">
          <FilePlus2 aria-hidden className="mt-1 hidden size-6 shrink-0 text-primary @xl:block" />
          <div className="min-w-0">
            <h2 id="empty-ledger" className="text-xl font-semibold tracking-tight">{firstInvoice ? t("startTitle") : t("emptyCurrency", { currency: dashboard.currencyCode })}</h2>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t("startHint")}</p>
          </div>
        </div>
        <Button asChild className="min-h-11 @max-sm:w-full">
          <Link href="/dashboard/invoices/new"><Plus aria-hidden />{t(firstInvoice ? "firstInvoice" : "newInvoice")}</Link>
        </Button>
      </section>}

      <dl className="bx-enter-late grid grid-cols-2 border-y @4xl:grid-cols-[1.4fr_1.35fr_0.75fr_0.8fr]">
        <div className="bk-weave col-span-2 min-w-0 bg-primary px-4 pt-4 pb-2 text-primary-foreground @xl:col-span-1 @xl:px-5 @xl:pt-5 print:bg-transparent print:text-foreground">
          <dt className="text-sm font-medium">{t("outstandingReceivables")}</dt>
          <dd className="bk-amount mt-1.5 text-3xl font-bold tracking-tight wrap-anywhere">{formatFullCurrency(dashboard.revenue.outstanding)}</dd>
          <dd className="text-sm">{dashboard.invoices.overdue > 0 ? (
            <Link href={invoiceListHref("overdue", dashboard.currencyCode)}
              className="inline-flex min-h-11 items-center gap-2 rounded-sm font-semibold underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-current focus-visible:outline-offset-2">
              {t("overdueCount", { count: dashboard.invoices.overdue })}
              <ArrowRight aria-hidden className="size-4 shrink-0" />
            </Link>
          ) : <span className="inline-flex min-h-11 items-center">{t("noOverdue")}</span>}</dd>
        </div>
        <div className="col-span-2 min-w-0 py-4 @xl:col-span-1 @xl:p-5">
          <dt className="text-sm font-medium">{t("revenueThisMonth")}</dt>
          <dd className="bk-amount mt-1.5 text-2xl font-semibold tracking-tight wrap-anywhere @4xl:text-3xl">{formatFullCurrency(dashboard.revenue.thisMonth)}</dd>
          {dashboard.revenue.posThisMonth != null && <dd className="mt-1.5 text-sm text-muted-foreground tabular-nums wrap-anywhere">
            {locale === "id" ? "Dari kasir" : "From POS"} {formatFullCurrency(dashboard.revenue.posThisMonth)}
          </dd>}
          <dd className="bk-amount mt-1.5 text-sm text-muted-foreground wrap-anywhere">{t("totalRevenue", { amount: formatFullCurrency(dashboard.revenue.total) })}</dd>
        </div>
        <div className="min-w-0 border-t border-dashed py-3 pr-2 @4xl:border-t-0 @4xl:border-l @4xl:border-solid @4xl:p-5">
          <dt className="text-sm text-muted-foreground">{t("totalInvoice")}</dt>
          <dd className="bk-amount mt-1.5 text-2xl font-semibold tracking-tight wrap-anywhere @4xl:text-3xl">{dashboard.invoices.total}</dd>
        </div>
        <div className="min-w-0 border-t border-dashed py-3 pl-2 text-right @4xl:border-t-0 @4xl:border-l @4xl:border-solid @4xl:p-5 @4xl:pr-0 @4xl:text-left">
          <dt className="text-sm text-muted-foreground">{t("totalCustomers")}</dt>
          <dd className="bk-amount mt-1.5 text-2xl font-semibold tracking-tight wrap-anywhere @4xl:text-3xl">{dashboard.customers.total}</dd>
        </div>
      </dl>

      {hasInvoices && <>
        <section aria-labelledby="recent-invoices">
          <div className="flex flex-wrap items-center justify-between gap-x-4">
            <h2 id="recent-invoices" className="text-xl font-semibold tracking-tight">{t("recentInvoices")}</h2>
            <div className="flex flex-wrap items-center gap-x-4 text-sm font-medium text-primary print:hidden [&_a]:inline-flex [&_a]:min-h-11 [&_a]:items-center [&_a]:gap-1 [&_a]:underline-offset-4 [&_a:hover]:underline">
              <Link href={invoiceListHref("overdue", dashboard.currencyCode)}>{invoiceLabels("overdue")}</Link>
              <Link href={invoiceListHref("paid", dashboard.currencyCode)}>{invoiceLabels("paid")}</Link>
              <Link href={invoiceListHref(null, dashboard.currencyCode)}>{t("allInvoices")}<ArrowRight aria-hidden className="size-4" /></Link>
            </div>
          </div>
          {recentInvoices.length === 0 ? <p className="py-4 text-sm text-muted-foreground">{t("noInvoices")}</p> : <>
            <div aria-hidden className={`mt-2 border-b border-foreground/25 py-2 text-[0.8125rem] font-medium text-muted-foreground ${row}`}>
              <div className={columns}>
                <span>{invoiceLabels("customer")}</span>
                <span className="hidden @4xl:block">{invoiceLabels("dueDate")}</span>
                <span className="hidden @4xl:block">{tc("status")}</span>
                <span className="hidden text-right @4xl:block">{receipt("total")}</span>
                <span className="text-right">{detail("remainingBalance")}</span>
              </div>
            </div>
            <ul className="divide-y border-b border-foreground/25">
              {recentInvoices.map(invoice => {
                const issued = ["sent", "partial", "overdue"].includes(invoice.status);
                const showBalance = !invoice.pendingPosting && (issued || invoice.status === "paid") && invoice.remaining != null;
                const collectible = showBalance && issued && BigInt(invoice.remaining) > BigInt(0);
                const review = showBalance && invoice.status === "paid" && BigInt(invoice.remaining) > BigInt(0);
                const overdue = collectible && calendarDaysPastDue(invoice.dueDate, today) > 0;
                const payment = new URLSearchParams({ invoiceId: invoice.id, from: "dashboard", currencyCode: invoice.currencyCode });
                const money = (value: MinorAmount) => formatMoney(value, invoice.currencyCode, invoice.currencyMinorUnit);
                const due = Date.parse(invoice.dueDate);
                const date = Number.isFinite(due) ? dates.format(due) : "–";
                const status = invoice.pendingPosting ? "pending" : review ? "review" : overdue ? "overdue" : invoice.status;
                return <li key={invoice.id} className={`${row} py-2`}>
                  <Link href={`/dashboard/invoices/${encodeURIComponent(invoice.id)}`}
                    className={`group min-w-0 items-start gap-y-1 py-1 text-sm wrap-anywhere hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring @4xl:items-center ${columns}`}>
                    <span className="row-span-3 @4xl:row-span-1">
                      <span className="block font-semibold text-primary underline-offset-4 group-hover:underline">{invoice.customer}</span>
                      <span id={`recent-${invoice.id}`} className="mt-0.5 block font-mono text-[0.8125rem] text-muted-foreground">{invoice.invoiceNumber}</span>
                      <span className="mt-1 block text-xs text-muted-foreground @4xl:hidden">{invoiceLabels("dueOn", { date })}</span>
                    </span>
                    <span className="hidden @4xl:block"><span className="sr-only">{invoiceLabels("dueDate")} </span>{date}</span>
                    <span className={`col-start-2 row-start-3 text-right text-[0.8125rem] font-semibold @4xl:col-start-auto @4xl:row-start-auto @4xl:text-left @4xl:text-sm ${getStatusColor(status)}`}>
                      {invoice.pendingPosting ? gateway("label") : review ? t("checkPayment") : overdue ? invoiceLabels("overdue") : STATUS_LABELS[invoice.status] || invoice.status}
                    </span>
                    <span className="bk-amount text-right text-[0.8125rem] text-muted-foreground @4xl:text-sm">
                      <span className="@4xl:sr-only">{receipt("total")} </span>{money(invoice.total)}
                    </span>
                    <span className="bk-amount col-start-2 row-start-1 text-right font-semibold @4xl:col-start-auto @4xl:row-start-auto">
                      <span className="sr-only">{detail("remainingBalance")} </span>{showBalance ? money(invoice.remaining) : "—"}
                    </span>
                  </Link>
                  {role === "owner" && collectible && <Button asChild variant="outline" className="min-h-11 w-full print:hidden">
                    <Link href={"/dashboard/payments/new?" + payment} aria-describedby={`recent-${invoice.id}`}>
                      <Wallet aria-hidden />{detail("recordPayment")}
                    </Link>
                  </Button>}
                </li>;
              })}
            </ul>
          </>}
        </section>

        <div className="grid gap-6 @3xl:grid-cols-2">
          <section className="min-w-0" aria-labelledby="top-debtors">
            <h2 id="top-debtors" className="mb-3 text-lg font-semibold tracking-tight">{t("topDebtors")}</h2>
            {chartData.topDebtors.length === 0
              ? <p className="py-4 text-sm text-muted-foreground">{t("noOutstandingDebt")}</p>
              : <ul className="divide-y">{chartData.topDebtors.map(debtor =>
                <li key={debtor.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3 text-sm wrap-anywhere">
                  <span className="min-w-0 flex-1 basis-28">{debtor.name}</span>
                  <span className="bk-amount ml-auto text-right font-semibold">{chartMoney(debtor.total)}</span>
                </li>)}</ul>}
          </section>
          <section className="min-w-0 border-t border-dashed pt-5 @3xl:border-t-0 @3xl:border-l @3xl:pt-0 @3xl:pl-6" aria-labelledby="invoice-status">
            <h2 id="invoice-status" className="mb-5 text-lg font-semibold tracking-tight">{t("invoiceStatus")}</h2>
            <dl className="space-y-4">{statuses.map(([status, count]) =>
              <div key={status} className="grid grid-cols-[minmax(6rem,auto)_1fr_minmax(2rem,auto)] items-center gap-3 text-sm">
                <dt>{STATUS_LABELS[status] || status}</dt>
                <dd aria-hidden className="h-1.5 overflow-hidden rounded-sm bg-muted"><div className="h-full" style={{ backgroundColor: STATUS_COLORS[status], width: `${count / maxStatus * 100}%` }} /></dd>
                <dd className="bk-amount text-right font-semibold">{count}</dd>
              </div>)}</dl>
          </section>
        </div>

      </>}
      {hasSales && <section className="min-w-0 border-t pt-5" aria-labelledby="revenue-trend">
          <h2 id="revenue-trend" className="mb-4 text-lg font-semibold tracking-tight">{t("revenueTrend")}</h2>
          {monthly.some(month => month.plotted !== 0)
            ? <ResponsiveContainer width="100%" height={230}>
              <AreaChart data={monthly} margin={{ left: 0, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-border" />
                <XAxis dataKey="month" tickLine={false} axisLine={false} tick={{ fill: "var(--muted-foreground)", fontSize: 12 }} />
                <YAxis tickLine={false} axisLine={false} tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  tickFormatter={value => chartAxis.format(value / 10 ** chartData.currencyMinorUnit)} />
                <Tooltip formatter={(_, __, item) => [chartMoney(item.payload.revenue), t("payments")]}
                  contentStyle={{ backgroundColor: "var(--card)", color: "var(--card-foreground)", border: "1px solid var(--border)", borderRadius: "8px" }} />
                <Area isAnimationActive={false} type="monotone" dataKey="plotted" stroke="var(--primary)" strokeWidth={2} fill="var(--primary)" fillOpacity={0.09} />
              </AreaChart>
            </ResponsiveContainer> : <p className="py-4 text-sm text-muted-foreground">{t("noRevenueData")}</p>}
      </section>}
    </div>
  );
}
