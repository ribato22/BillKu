"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { HistoricalCosts } from "@/components/historical-costs";
import { authService } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";

interface InvoiceMargin {
  status: "draft" | "historical" | "incomplete" | "complete" | "out_of_range";
  currencyCode: string;
  currencyMinorUnit: number;
  netSales: number | null;
  totalCost: number | null;
  grossProfit: number | null;
  marginPercent: number | null;
  missingCostCount: number;
  returnCount?: number;
  manualCreditAmount?: number;
  historicalCostCount?: number;
  deliveryCost?: {
    issued: MinorAmount;
    actual: MinorAmount;
    difference: MinorAmount;
    unverifiedCount: number;
  };
}

export function InvoiceMarginCard({ invoiceId }: { invoiceId: string }) {
  const t = useTranslations("invoiceMargin");
  const locale = useLocale();
  const [margin, setMargin] = useState<InvoiceMargin | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth("/invoices/" + encodeURIComponent(invoiceId) + "/margin", {
        signal: controller.signal, cache: "no-store",
      });
      if (!response.ok) throw new Error("Invoice margin unavailable");
      const { data } = await response.json();
      if (!controller.signal.aborted) setMargin(data);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [invoiceId, attempt]);

  if (margin?.status === "draft") return null;
  const money = (value: MinorAmount | null) => value === null || !margin
    ? t("unavailable")
    : formatMoney(value, margin.currencyCode, margin.currencyMinorUnit);
  const credit = margin?.manualCreditAmount;
  const delivery = margin?.deliveryCost;
  const title = credit ? (margin?.returnCount ? "creditReturnTitle" : "creditTitle") :
    margin?.returnCount ? "returnTitle" : delivery ? "deliveryTitle" : "title";

  return <section aria-labelledby="invoice-margin-title" className="print:hidden">
    <Card className="gap-4 p-4 sm:p-6">
      <div>
        <h2 id="invoice-margin-title" className="font-semibold">{t(title)}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t(margin?.returnCount ? "returnBasis" : "basis")}</p>
      </div>
      {failed ? <div className="space-y-2">
        <p role="alert" className="text-sm">{t("loadError")}</p>
        <Button type="button" variant="outline" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>{t("retry")}</Button>
      </div> : !margin ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> : <>
        {!!credit && <div className="space-y-1 border-l-2 border-primary pl-3 text-sm wrap-anywhere">
          <p className="font-medium tabular-nums">{t("creditApplied", { amount: money(credit) })}</p>
          <p className="text-muted-foreground">{t("creditBasis")}</p>
          {margin.netSales === 0 && <p className="text-muted-foreground">{t("zeroSales")}</p>}
        </div>}
        <dl className="grid gap-3 text-sm wrap-anywhere sm:grid-cols-3">
          <div><dt className="text-muted-foreground">{t("sales")}</dt><dd className="font-medium tabular-nums">{money(margin.netSales)}</dd></div>
          <div><dt className="text-muted-foreground">{t("cost")}</dt><dd className="font-medium tabular-nums">{margin.totalCost === null && margin.status !== "out_of_range" ? t("unknownCost") : money(margin.totalCost)}</dd></div>
          <div><dt className="text-muted-foreground">{t("profit")}</dt><dd className="font-semibold tabular-nums">
            {money(margin.grossProfit)}
            {margin.marginPercent !== null && <span className="ml-2 text-sm font-normal text-muted-foreground">
              {new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(margin.marginPercent / 100)}
            </span>}
          </dd></div>
        </dl>
        {delivery && <div className="space-y-2 border-t pt-3 text-sm wrap-anywhere">
          {BigInt(delivery.difference) !== BigInt(0) && <>
            <h3 className="font-medium">{t(delivery.unverifiedCount ? "verifiedDeliveryCost" : "deliveryCost")}</h3>
            <dl className="grid gap-2 tabular-nums sm:grid-cols-3 sm:gap-3">
              <div className="flex flex-wrap justify-between gap-x-2 sm:block">
                <dt className="text-muted-foreground">{t("atIssue")}</dt>
                <dd className="font-medium">{money(delivery.issued)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-x-2 sm:block">
                <dt className="text-muted-foreground">{t("atDelivery")}</dt>
                <dd className="font-medium">{money(delivery.actual)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-x-2 sm:block">
                <dt className="text-muted-foreground">{t("costDifference")}</dt>
                <dd className="font-semibold">{BigInt(delivery.difference) > 0 ? "+" : ""}{money(delivery.difference)}</dd>
              </div>
            </dl>
            <p className="text-muted-foreground">{t("deliveryBasis")}</p>
          </>}
          {delivery.unverifiedCount > 0 && <p>{t("unverifiedDelivery", { count: delivery.unverifiedCount })}</p>}
        </div>}
        {margin.status === "historical" && <p className="text-sm text-muted-foreground">{t("historical")}</p>}
        {margin.status === "out_of_range" && <p className="text-sm text-muted-foreground">{t("outOfRange")}</p>}
        {margin.status === "incomplete" && <p className="text-sm text-muted-foreground">{t("incomplete", { count: margin.missingCostCount })}</p>}
        {(margin.status === "historical" || margin.status === "incomplete" || !!margin.historicalCostCount) &&
          <HistoricalCosts entry={{ invoiceId, historyOnly: margin.missingCostCount === 0 && !!margin.historicalCostCount }}
            refresh={() => { setMargin(null); setAttempt(n => n + 1); }} />}
      </>}
    </Card>
  </section>;
}
