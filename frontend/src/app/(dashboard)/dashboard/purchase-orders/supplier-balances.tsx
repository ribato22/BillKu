"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CalendarClock, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { reportUnits, type MinorAmount } from "@/lib/money";
import { orderMoney, type Purchase } from "./order";
import { PendingReturns } from "./supplier-returns";
import { LegacyPayment } from "./supplier-payment";

interface CurrencyGroup {
  currencyCode: string;
  currencyMinorUnit: number;
  remainingAmount: MinorAmount;
  overdueAmount: MinorAmount;
  pendingRefundAmount: MinorAmount;
  pendingReplacementQty: number;
  orders: Purchase[];
}

function bySupplier(orders: Purchase[]) {
  const vendors = new Map<string, Purchase[]>();
  // Keep the oldest overdue bills first. Orders without a due date follow dated bills.
  const due = (order: Purchase) => order.dueDate ? Date.parse(order.dueDate) : Number.MAX_SAFE_INTEGER;
  for (const order of [...orders].sort((a, b) => due(a) - due(b))) {
    if (!vendors.has(order.vendorName)) vendors.set(order.vendorName, []);
    vendors.get(order.vendorName)!.push(order);
  }
  return Array.from(vendors);
}

export function SupplierBalances({ open, pending }: { open: (id: string) => void; pending: boolean }) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const locale = useLocale();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const [groups, setGroups] = useState<CurrencyGroup[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth("/purchase-orders/payables", {
        signal: controller.signal, cache: "no-store",
      });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (!Array.isArray(data)) throw new Error();
      if (!controller.signal.aborted) setGroups(data);
    }
    load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  if (failed) return <div role="alert" className="space-y-3">
    <p>{t("loadError")}</p>
    <Button variant="outline" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>{common("tryAgain")}</Button>
  </div>;
  if (!groups) return <p role="status">{common("loading")}</p>;
  if (!groups.length) return <div className="space-y-2 rounded-xl border border-dashed p-8 text-center">
    <h2 className="font-semibold">{t("noPayables")}</h2>
    <p className="text-sm text-muted-foreground">{t("creditHint")}</p>
  </div>;
  return <>
    <p className="text-sm text-muted-foreground">{t("payablesHint")}</p>
    {groups.map(group => <section key={group.currencyCode} aria-label={group.currencyCode}
      className="bk-paper bk-amount divide-y">
      <div className="bk-weave space-y-2 p-4">
        <h2 className="text-sm font-medium text-muted-foreground">{t("balance")} · {group.currencyCode}</h2>
        <p className="text-2xl font-semibold tracking-tight">{orderMoney(group, group.remainingAmount)}</p>
        <PendingReturns summary={group} />
        {BigInt(group.overdueAmount) > 0 && <p role="status" className="flex items-center gap-2 text-sm font-medium text-destructive">
          <CalendarClock className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{t("overdueAmount", { amount: orderMoney(group, group.overdueAmount) })}</span>
        </p>}
      </div>
      {bySupplier(group.orders).map(([vendor, orders]) => {
        const total = orders.reduce((sum, order) =>
          sum + reportUnits(order.remainingAmount, order.currencyMinorUnit, group.currencyMinorUnit), BigInt(0));
        return <div key={vendor}>
          <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 bg-muted/50 px-4 py-3 font-semibold">
            <h3 className="min-w-0 break-words">{vendor}</h3>
            <p className="ml-auto text-right">{orderMoney(group, String(total))}</p>
          </div>
          <ul className="divide-y">
            {orders.map(order => <li key={order.id}>
              <button type="button" disabled={pending} onClick={() => open(order.id)}
                className="flex w-full items-center gap-2 p-4 text-left text-sm hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex flex-wrap justify-between gap-x-2 font-medium">
                    <span className="bk-code">{order.orderNumber}</span>
                    <span className="ml-auto text-right">{orderMoney(order, order.remainingAmount)}</span>
                  </span>
                  {BigInt(order.remainingAmount) > 0 && <span className={order.overdue ? "block font-medium text-destructive" : "block text-muted-foreground"}>
                    {order.dueDate ? t(order.overdue ? "overdue" : "dueOn", { date: dates.format(new Date(order.dueDate)) }) : t("noDue")}
                  </span>}
                  <LegacyPayment order={order} dates={dates} />
                  <PendingReturns summary={order} />
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>)}
          </ul>
        </div>;
      })}
    </section>)}
  </>;
}
