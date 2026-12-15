"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useFormatter, useLocale, useTranslations } from "next-intl";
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
import { formatMinor } from "@/lib/money";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { CustomerStatementLink } from "@/components/customer-statement-link";
import { invoiceListHref } from "@/lib/invoice-list";
import { agingReportHref, isAgingKey, type AgingKey } from "@/lib/receivables-aging";
import { AgingGroups, type AgingGroup } from "./aging-groups";

interface ReceivablesSummary extends ReportCurrency {
  pendingPosting?: { invoiceCount: number; amount: number | string };
  reconciliation: { id: string; invoiceNumber: string; customerName: string; remaining: number }[];
  customerCount: number;
  currencyCode: string;
  topDebtors: {
    customerId: string;
    customerName: string;
    invoiceCount: number;
    remainingAmount: number;
    remainingAmountExact?: string;
  }[];
}

export default function ReceivablesPage() {
  return <Suspense><ReceivablesView /></Suspense>;
}

function ReceivablesView() {
  const { business } = useAuth();
  const params = useSearchParams();
  const router = useRouter();
  const requested = params.get("currencyCode") ?? "";
  const currency = /^[A-Z]{3}$/.test(requested) ? requested : "";
  const group = params.get("aging");
  const selected = isAgingKey(group) ? group : null;

  function changeGroup(key: AgingKey | null) {
    const query = new URLSearchParams();
    if (key) query.set("aging", key);
    if (currency) query.set("currencyCode", currency);
    router.replace("/dashboard/receivables" + (query.size ? "?" + query : ""), { scroll: false });
  }
  function changeCurrency(code: string) {
    router.replace(selected ? agingReportHref(selected, code) : "/dashboard/receivables?currencyCode=" + encodeURIComponent(code), { scroll: false });
  }
  return business ? <ReceivablesReport key={business.id + ":" + currency} currency={currency} selected={selected}
    onCurrencyChange={changeCurrency} onSelect={changeGroup} /> : null;
}

function ReceivablesReport({ currency, selected, onCurrencyChange, onSelect }: {
  currency: string; selected: AgingKey | null; onCurrencyChange: (code: string) => void; onSelect: (key: AgingKey | null) => void;
}) {
  const { role } = useAuth();
  const t = useTranslations("receivables");
  const tc = useTranslations("common");
  const tl = useTranslations("billingLedger");
  const [working, setWorking] = useState(false);
  const gateway = useTranslations("pendingGateway");
  const [actionError, setActionError] = useState("");
  const format = useFormatter();
  const locale = useLocale();
  const [report, setReport] = useState<{ summary: ReceivablesSummary; groups: AgingGroup[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function loadReport() {
      try {
        const params = new URLSearchParams();
        if (currency) params.set("currencyCode", currency);
        const summaryUrl = "/receivables/summary" + (params.size ? "?" + params : "");
        params.set("details", "true");
        const [summary, aging] = await Promise.all([summaryUrl, "/receivables/aging?" + params].map(async path => {
          const response = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
          if (!response.ok) throw new Error("Failed to load receivables");
          return (await response.json()).data;
        }));
        if (summary.currencyCode !== aging.currencyCode || summary.currencyMinorUnit !== aging.currencyMinorUnit
          || !Array.isArray(aging.groups) || aging.groups.length !== 5
          || !aging.groups.every((group: AgingGroup) => isAgingKey(group.key) && Array.isArray(group.invoices))) {
          throw new Error("Incomplete aging report");
        }
        if (!controller.signal.aborted) setReport({ summary, groups: aging.groups });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void loadReport();
    return () => controller.abort();
  }, [retry, currency]);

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
        <Loader2 aria-label={tc("loading")} role="status" className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const { summary, groups } = report;
  const topDebtors = summary.topDebtors;
  const currentGroup = groups.find(group => group.key === "current");
  const totalCurrent = BigInt(currentGroup?.totalAmount ?? 0);
  const totalOutstanding = groups.reduce((sum, group) => sum + BigInt(group.totalAmount), BigInt(0));
  const totalOverdue = totalOutstanding - totalCurrent;
  const invoiceCount = groups.reduce((sum, group) => sum + group.count, 0);
  const overdueCount = invoiceCount - (currentGroup?.count ?? 0);
  const digits = summary.currencyMinorUnit;
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency", currency: summary.currencyCode, minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  function formatCurrency(amount: number | string | bigint) {
    return formatMinor(String(amount), digits, formatter);
  }
  const overduePercent = totalOutstanding ? Number(totalOverdue) / Number(totalOutstanding) * 100 : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-muted-foreground">
          {t("subtitle")}
        </p>
      </div>

      <CurrencyPicker value={summary.currencyCode} options={summary.availableCurrencies} onChange={onCurrencyChange} />
      {summary.pendingPosting && <aside aria-label={gateway("label")} className="rounded-xl border bg-muted/40 p-4 text-sm">
        <h2 className="font-semibold">{gateway("label")} · {formatCurrency(summary.pendingPosting.amount)}</h2>
        <p className="mt-1">{gateway("excluded", { count: summary.pendingPosting.invoiceCount })}</p>
        {role === "owner" && <Link className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4"
          href="/dashboard/payments">{gateway("review")}</Link>}
      </aside>}
      {!!summary.reconciliation?.length && <Card><CardHeader><CardTitle>{tl("review")}</CardTitle><p>{tl("reviewHint")}</p></CardHeader>
        <CardContent className="space-y-3">{summary.reconciliation.map(row => <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <Link className="underline" href={"/dashboard/invoices/" + row.id}>{row.invoiceNumber}</Link><span>{row.customerName}</span>
          <span>{tl("remaining")} {formatCurrency(row.remaining)}</span><Button variant="outline" disabled={working} onClick={async () => {
            if (!window.confirm(tl("reopenConfirm"))) return;
            setWorking(true); setActionError("");
            try {
              const response = await authService.fetchWithAuth("/receivables/reconciliation/" + row.id + "/reopen", { method: "POST" });
              if (!response.ok) throw new Error();
              setReport(null); setRetry(n => n + 1);
            } catch { setActionError(tl("failed")); } finally { setWorking(false); }
          }}>{tl("reopen")}</Button></div>)}{actionError && <p role="alert">{actionError}</p>}</CardContent></Card>}

      <AgingGroups groups={groups} selected={selected} onSelect={onSelect} owner={role === "owner"}
        currency={summary.currencyCode} digits={digits} total={totalOutstanding} money={formatCurrency} />

      {/* Summary Cards */}
      <div className="bk-paper bk-summary bk-amount grid gap-px overflow-hidden sm:grid-cols-2 xl:grid-cols-4">
        <Card className="bk-weave bg-accent">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("totalReceivables")}
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="wrap-anywhere text-2xl font-semibold tracking-tight text-primary">
              {formatCurrency(totalOutstanding)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("unpaidInvoices", { count: invoiceCount })}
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
            <div className="wrap-anywhere text-2xl font-semibold tracking-tight text-destructive">
              {formatCurrency(totalOverdue)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("overdueInvoices", { count: overdueCount })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("notYetDue")}
            </CardTitle>
            <Clock className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="wrap-anywhere text-2xl font-semibold tracking-tight">
              {formatCurrency(totalCurrent)}
            </div>
            <p className="text-xs text-muted-foreground">
              {format.number(totalOutstanding ? Number(totalCurrent) / Number(totalOutstanding) : 0, { style: "percent" })}{" "}
              {t("ofTotal")}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("customers")}
            </CardTitle>
            <Users className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tracking-tight">
              {summary.customerCount}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("hasActiveReceivables")}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Overdue Progress */}
      {totalOutstanding > BigInt(0) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("overdueRatio")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="bk-amount flex flex-wrap justify-between gap-x-3 text-sm">
              <span className="text-muted-foreground">
                {t("overdueOf", {
                  overdue: formatCurrency(totalOverdue),
                  total: formatCurrency(totalOutstanding),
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
                        <span className="bk-amount font-medium text-(--partial)">
                          {formatCurrency(debtor.remainingAmountExact ?? debtor.remainingAmount)}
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
      {/* Quick Actions */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("quickActions")}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-3">
            <Button asChild variant="outline">
              <Link href={invoiceListHref("open", summary.currencyCode)}>
                <FileText className="mr-2 h-4 w-4" />
                {t("unpaidInvoicesButton")}
                <ArrowRight className="ml-2 h-4 w-4" />
              </Link>
            </Button>
            <Button asChild>
              <Link href={"/dashboard/payments/new?" + new URLSearchParams({ currencyCode: summary.currencyCode })}>{t("recordPayment")}</Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
