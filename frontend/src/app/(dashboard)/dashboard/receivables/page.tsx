"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Loader2,
  TrendingUp,
  AlertTriangle,
  Clock,
  Users,
  FileText,
  ArrowRight,
} from "lucide-react";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney } from "@/lib/money";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { CustomerStatementLink } from "@/components/customer-statement-link";

interface AgingBucket {
  label: string;
  count: number;
  totalAmount: number;
}

interface ReceivablesSummary extends ReportCurrency {
  reconciliation: { id: string; invoiceNumber: string; customerName: string; remaining: number }[];
  totalOutstanding: number;
  totalOverdue: number;
  totalCurrent: number;
  customerCount: number;
  invoiceCount: number;
  overdueCount: number;
  currencyCode: string;
  topDebtors: {
    customerId: string;
    customerName: string;
    invoiceCount: number;
    remainingAmount: number;
  }[];
}

export default function ReceivablesPage() {
  const { business } = useAuth();
  return business ? <ReceivablesReport key={business.id} /> : null;
}

function ReceivablesReport() {
  const { role } = useAuth();
  const t = useTranslations("receivables");
  const tc = useTranslations("common");
  const tl = useTranslations("billingLedger");
  const [currency, setCurrency] = useState("");
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState("");
  const format = useFormatter();
  const [report, setReport] = useState<{ summary: ReceivablesSummary; buckets: AgingBucket[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function loadReport() {
      try {
        const [summary, aging] = await Promise.all(
          ["/receivables/summary", "/receivables/aging"].map(async (path) => {
            const response = await authService.fetchWithAuth(path + (currency ? "?currencyCode=" + encodeURIComponent(currency) : ""), { signal: controller.signal });
            if (!response.ok) throw new Error("Failed to load receivables");
            return (await response.json()).data;
          }),
        );
        if (!controller.signal.aborted) setReport({ summary, buckets: aging.buckets });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void loadReport();
    return () => controller.abort();
  }, [retry, currency]);

  function getBucketColor(index: number): string {
    const colors = [
      "bg-green-500",
      "bg-yellow-500",
      "bg-orange-500",
      "bg-red-500",
      "bg-red-700",
    ];
    return colors[index] || "bg-gray-500";
  }

  if (failed) {
    return (
      <div role="alert" className="space-y-3">
        <p>{t("loadError")}</p>
        <Button variant="outline" onClick={() => { setFailed(false); setRetry((n) => n + 1); }}>
          {tc("tryAgain")}
        </Button>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const { summary, buckets } = report;
  const topDebtors = summary.topDebtors;
  const agingLabels: Record<string, string> = {
    "< 7 days": t("under7Days"),
    "7-14 days": t("days7to14"),
    "15-30 days": t("days15to30"),
    "> 30 days": t("over30Days"),
  };
  const agingBuckets = [
    { label: t("notYetDue"), totalAmount: summary.totalCurrent, count: summary.invoiceCount - summary.overdueCount },
    ...buckets.map((bucket) => ({ ...bucket, label: agingLabels[bucket.label] ?? bucket.label })),
  ];
  function formatCurrency(amount: number) {
    return formatMoney(amount, summary.currencyCode, summary.currencyMinorUnit);
  }
  const overduePercent =
    summary.totalOutstanding > 0
      ? (summary.totalOverdue / summary.totalOutstanding) * 100
      : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-muted-foreground">
          {t("subtitle")}
        </p>
      </div>

      <CurrencyPicker value={summary.currencyCode} options={summary.availableCurrencies} onChange={code => { setReport(null); setCurrency(code); }} />
      {!!summary.reconciliation?.length && <Card><CardHeader><CardTitle>{tl("review")}</CardTitle><p>{tl("reviewHint")}</p></CardHeader>
        <CardContent className="space-y-3">{summary.reconciliation.map(row => <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <Link className="underline" href={"/dashboard/invoices/" + row.id}>{row.invoiceNumber}</Link><span>{row.customerName}</span>
          <span>{tl("remaining")} {formatCurrency(row.remaining)}</span><Button variant="outline" disabled={working} onClick={async () => {
            if (!window.confirm(tl("reopenConfirm"))) return;
            setWorking(true); setActionError("");
            try {
              const response = await authService.fetchWithAuth("/receivables/reconciliation/" + row.id + "/reopen", { method: "POST" });
              if (!response.ok) throw new Error();
              setRetry(n => n + 1);
            } catch { setActionError(tl("failed")); } finally { setWorking(false); }
          }}>{tl("reopen")}</Button></div>)}{actionError && <p role="alert">{actionError}</p>}</CardContent></Card>}

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("totalReceivables")}
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {formatCurrency(summary.totalOutstanding)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("unpaidInvoices", { count: summary.invoiceCount })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("overdue")}
            </CardTitle>
            <AlertTriangle className="h-4 w-4 text-destructive" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-destructive">
              {formatCurrency(summary.totalOverdue)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("overdueInvoices", { count: summary.overdueCount })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("notYetDue")}
            </CardTitle>
            <Clock className="h-4 w-4 text-green-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-green-600">
              {formatCurrency(summary.totalCurrent)}
            </div>
            <p className="text-xs text-muted-foreground">
              {format.number(summary.totalOutstanding > 0 ? summary.totalCurrent / summary.totalOutstanding : 0, { style: "percent" })}{" "}
              {t("ofTotal")}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("customers")}
            </CardTitle>
            <Users className="h-4 w-4 text-blue-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-blue-600">
              {summary.customerCount}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("hasActiveReceivables")}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Overdue Progress */}
      {summary.totalOutstanding > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("overdueRatio")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">
                {t("overdueOf", {
                  overdue: formatCurrency(summary.totalOverdue),
                  total: formatCurrency(summary.totalOutstanding),
                })}
              </span>
              <span className="font-medium">
                {t("percentOverdue", { percent: Math.round(overduePercent) })}
              </span>
            </div>
            <Progress
              value={overduePercent}
              className="h-2"
            />
            {overduePercent > 50 && (
              <p className="text-xs text-destructive flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" />
                {t("overdueWarning")}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Aging Buckets */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="h-5 w-5" />
              {t("agingReport")}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {agingBuckets.map((bucket, index) => {
                const percent =
                  summary.totalOutstanding > 0
                    ? (bucket.totalAmount / summary.totalOutstanding) * 100
                    : 0;

                return (
                  <div key={bucket.label} className="space-y-1">
                    <div className="flex justify-between text-sm">
                      <span className="flex items-center gap-2">
                        <div
                          className={`w-3 h-3 rounded-full ${getBucketColor(index)}`}
                        />
                        {bucket.label}
                      </span>
                      <span className="font-medium">
                        {formatCurrency(bucket.totalAmount)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 bg-muted rounded-full h-2 overflow-hidden">
                        <div
                          className={`h-full ${getBucketColor(index)}`}
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                      <span className="text-xs text-muted-foreground w-12 text-right">
                        {bucket.count} inv
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>

        {/* Top Debtors */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Users className="h-5 w-5" />
              {t("topDebtors")}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {topDebtors.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                <Users className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>{t("noReceivables")}</p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("customerColumn")}</TableHead>
                    <TableHead className="text-right">{t("receivableColumn")}</TableHead>
                    <TableHead className="text-center">{t("invColumn")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {topDebtors.map((debtor) => (
                    <TableRow key={debtor.customerId}>
                      <TableCell className="font-medium">
                        {debtor.customerName}
                        {role === "owner" && <div className="mt-1"><CustomerStatementLink customerId={debtor.customerId} customerName={debtor.customerName} /></div>}
                      </TableCell>
                      <TableCell className="text-right">
                        <span className="font-medium text-orange-600">
                          {formatCurrency(debtor.remainingAmount)}
                        </span>
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge variant="outline">{debtor.invoiceCount}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Quick Actions */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("quickActions")}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-3">
            <Link href="/dashboard/invoices?status=open">
              <Button variant="outline">
                <FileText className="mr-2 h-4 w-4" />
                {t("unpaidInvoicesButton")}
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </Link>
            <Link href="/dashboard/payments/new">
              <Button>{t("recordPayment")}</Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
