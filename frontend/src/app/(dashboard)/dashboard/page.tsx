"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ArrowRight, FilePlus2, FileText, Plus, RefreshCw, TrendingUp, Users, Wallet } from "lucide-react";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { calendarDaysPastDue, invoiceListHref, reportJakartaDay } from "@/lib/invoice-list";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { PendingGateway } from "./payments/pending-gateway";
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
  invoices: {
    total: number;
    draft: number;
    sent: number;
    partial: number;
    paid: number;
    overdue: number;
  };
  revenue: {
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
  total: number;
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
      return "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400";
    case "sent":
      return "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400";
    case "partial":
      return "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400";
    case "draft":
      return "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400";
    default:
      return "bg-gray-100 text-gray-700";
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
  const gateway = useTranslations("pendingGateway");
  const tc = useTranslations("common");
  const { business, role, isAuthenticated, isLoading: authLoading } = useAuth();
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

  if (loading) {
    return <div role="status" className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
      <RefreshCw aria-hidden className="size-4 motion-safe:animate-spin" />{tc("loading")}
    </div>;
  }
  if (error || !dashboard || !chartData) {
    return <div className="flex h-64 flex-col items-center justify-center gap-4">
      <p role="alert" className="text-destructive">{error || t("loadError")}</p>
      <Button variant="outline" onClick={refresh}>{tc("tryAgain")}</Button>
    </div>;
  }

  const formatFullCurrency = (value: MinorAmount) => formatMoney(value, dashboard.currencyCode, dashboard.currencyMinorUnit);
  const chartMoney = (value: MinorAmount) => formatMoney(value, chartData.currencyCode, chartData.currencyMinorUnit);
  const chartAxis = new Intl.NumberFormat("id-ID", { style: "currency", currency: chartData.currencyCode, notation: "compact", maximumFractionDigits: 1 });
  const monthly = chartData.monthlyRevenue.map(row => ({ ...row, plotted: Number(row.revenue) }));
  const hasInvoices = dashboard.invoices.total > 0;
  const firstInvoice = dashboard.customers.total === 0 && (!currency || dashboard.currencyCode === business?.defaultCurrencyCode);
  const stats = [
    { title: t("revenueThisMonth"), value: formatFullCurrency(dashboard.revenue.thisMonth), icon: TrendingUp,
      note: t("totalRevenue", { amount: formatFullCurrency(dashboard.revenue.total) }) },
    { title: t("totalInvoice"), value: dashboard.invoices.total, icon: FileText },
    { title: t("totalCustomers"), value: dashboard.customers.total, icon: Users },
  ];
  const statuses = Object.entries(chartData.statusDistribution);
  const maxStatus = Math.max(1, ...statuses.map(([, count]) => count));

  return (
    <div className="mx-auto max-w-6xl space-y-6 pb-8">
      <header className="bx-enter flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{t("overviewTitle")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <CurrencyPicker value={dashboard.currencyCode} options={dashboard.availableCurrencies} onChange={setCurrency} />
          <Button variant="outline" size="icon" aria-label={tc("refresh")} title={tc("refresh")} onClick={refresh}><RefreshCw aria-hidden /></Button>
          {hasInvoices && <Button asChild><Link href="/dashboard/invoices/new"><Plus aria-hidden />{t("newInvoice")}</Link></Button>}
        </div>
      </header>
      {role === "owner" && <PendingGateway />}
      {role === "owner" && <ReminderRecovery />}

      {!hasInvoices && <section className="bx-enter-late flex flex-wrap items-center justify-between gap-5 rounded-xl border border-primary/25 bg-secondary/55 p-5 sm:p-7" aria-labelledby="empty-ledger">
        <div className="flex min-w-0 items-start gap-4">
          <span className="hidden rounded-lg bg-background p-3 text-primary sm:inline-flex"><FilePlus2 aria-hidden className="size-6" /></span>
          <div className="min-w-0">
            <h2 id="empty-ledger" className="text-xl font-semibold tracking-tight">{firstInvoice ? t("startTitle") : t("emptyCurrency", { currency: dashboard.currencyCode })}</h2>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t("startHint")}</p>
          </div>
        </div>
        <Button asChild><Link href="/dashboard/invoices/new"><Plus aria-hidden />{t(firstInvoice ? "firstInvoice" : "newInvoice")}</Link></Button>
      </section>}

      <dl className="bx-enter-late grid grid-cols-2 overflow-hidden rounded-xl border bg-card lg:grid-cols-[1.35fr_1.2fr_0.85fr_0.8fr]">
        <div className="col-span-2 min-w-0 border-b bg-primary px-5 py-5 text-primary-foreground sm:col-span-1 sm:border-r lg:border-b-0">
          <dt className="flex items-center gap-2 text-sm font-medium"><Wallet aria-hidden className="size-4" />{t("outstandingReceivables")}</dt>
          <dd className="mt-3 break-words text-3xl font-semibold tracking-tight tabular-nums">{formatFullCurrency(dashboard.revenue.outstanding)}</dd>
          <dd className="mt-1 text-sm">{dashboard.invoices.overdue > 0 ? (
            <Link href={invoiceListHref("overdue", dashboard.currencyCode)}
              className="inline-flex min-h-11 items-center gap-2 rounded-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2">
              {t("overdueCount", { count: dashboard.invoices.overdue })}
              <ArrowRight aria-hidden className="size-4 shrink-0" />
            </Link>
          ) : t("noOverdue")}</dd>
        </div>
        {stats.map(({ title, value, icon: Icon, note }, index) => (
          <div key={title} className={`min-w-0 px-5 py-5 ${index === 0 ? "col-span-2 border-b sm:col-span-1" : index === 1 ? "border-r" : ""} lg:border-b-0 lg:border-r last:lg:border-r-0`}>
            <dt className="flex items-center gap-2 text-sm font-medium text-muted-foreground"><Icon aria-hidden className="size-4 shrink-0" />{title}</dt>
            <dd className="mt-3 break-words text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
            {note && <dd className="mt-1 text-sm text-muted-foreground">{note}</dd>}
          </div>
        ))}
      </dl>

      {hasInvoices && <>
        <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
          <Card className="min-w-0 gap-3 shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle>{t("recentInvoices")}</CardTitle>
              <Link href={invoiceListHref(null, dashboard.currencyCode)} className="inline-flex min-h-9 items-center gap-1 text-sm font-medium text-primary hover:underline">{t("allInvoices")}<ArrowRight aria-hidden className="size-4" /></Link>
            </CardHeader>
            <CardContent>
              {recentInvoices.length === 0 ? <p className="py-4 text-sm text-muted-foreground">{t("noInvoices")}</p> :
                <ul className="divide-y">{recentInvoices.map(invoice => {
                  const overdue = !invoice.pendingPosting && (invoice.status === "sent" || invoice.status === "partial") && invoice.total > 0 && calendarDaysPastDue(invoice.dueDate, today) > 0;
                  return <li key={invoice.id}>
                    <Link href={`/dashboard/invoices/${encodeURIComponent(invoice.id)}`} className="group flex items-center justify-between gap-3 rounded-sm py-3 hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring">
                      <span className="min-w-0"><span className="block break-all text-sm font-semibold group-hover:text-primary">{invoice.invoiceNumber}</span>
                        <span className="block break-words text-sm text-muted-foreground">{invoice.customer}</span></span>
                      <span className="shrink-0 text-right"><span className="block text-sm font-medium tabular-nums">{formatMoney(invoice.total, invoice.currencyCode, invoice.currencyMinorUnit)}</span>
                        <span className={`inline-block rounded-md px-1.5 py-0.5 text-xs font-medium ${overdue ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300" : getStatusColor(invoice.status)}`}>
                          {invoice.pendingPosting ? gateway("label") : overdue ? t("overdue") : STATUS_LABELS[invoice.status] || invoice.status}</span></span>
                    </Link>
                  </li>;
                })}</ul>}
            </CardContent>
          </Card>
          <Card className="min-w-0 gap-3 shadow-none">
            <CardHeader><CardTitle>{t("topDebtors")}</CardTitle></CardHeader>
            <CardContent>{chartData.topDebtors.length === 0
              ? <p className="py-4 text-sm text-muted-foreground">{t("noOutstandingDebt")}</p>
              : <ul className="divide-y">{chartData.topDebtors.map(debtor =>
                <li key={debtor.id} className="flex items-baseline justify-between gap-3 py-3 text-sm">
                  <span className="min-w-0 break-words">{debtor.name}</span><span className="shrink-0 font-semibold tabular-nums">{chartMoney(debtor.total)}</span>
                </li>)}</ul>}</CardContent>
          </Card>
        </div>
        <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
          <Card className="min-w-0 gap-3 shadow-none">
            <CardHeader><CardTitle>{t("revenueTrend")}</CardTitle></CardHeader>
            <CardContent>{monthly.some(month => month.plotted !== 0)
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
            </CardContent>
          </Card>
          <Card className="min-w-0 gap-3 shadow-none">
            <CardHeader><CardTitle>{t("invoiceStatus")}</CardTitle></CardHeader>
            <CardContent><dl className="space-y-4">{statuses.map(([status, count]) =>
              <div key={status} className="grid grid-cols-[minmax(5rem,auto)_1fr_2rem] items-center gap-3 text-sm">
                <dt>{STATUS_LABELS[status] || status}</dt>
                <dd aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full" style={{ backgroundColor: STATUS_COLORS[status], width: `${count / maxStatus * 100}%` }} /></dd>
                <dd className="text-right font-semibold tabular-nums">{count}</dd>
              </div>)}</dl></CardContent>
          </Card>
        </div>
      </>}
    </div>
  );
}
