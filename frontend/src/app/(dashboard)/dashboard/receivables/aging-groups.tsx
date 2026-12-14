"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { ChevronDown, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ReminderPreview } from "@/components/reminder-preview";
import { agingPaymentHref, type AgingKey } from "@/lib/receivables-aging";

interface AgingInvoice {
  id: string;
  invoiceNumber: string;
  customerName: string;
  dueDate: string;
  remaining: number | string;
  invoiceCurrencyMinorUnit?: number;
}

export interface AgingGroup {
  key: AgingKey;
  count: number;
  totalAmount: number | string;
  invoices: AgingInvoice[];
}

const bands = {
  current: { label: "notYetDue", color: "bg-emerald-500" },
  days1_6: { label: "under7Days", color: "bg-amber-400" },
  days7_14: { label: "days7to14", color: "bg-orange-500" },
  days15_30: { label: "days15to30", color: "bg-rose-500" },
  days31_plus: { label: "over30Days", color: "bg-rose-700" },
} as const;

export function AgingGroups({ groups, selected, onSelect, currency, digits, owner, total, money }: {
  groups: AgingGroup[]; selected: AgingKey | null; onSelect: (key: AgingKey | null) => void;
  currency: string; digits: number; owner: boolean;
  total: bigint; money: (amount: number | string) => string;
}) {
  const t = useTranslations("receivables");
  const format = useFormatter();
  const selectedButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    selectedButton.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  return <Card className="min-w-0 gap-3 pb-0">
    <CardHeader className="px-4 sm:px-6">
      <CardTitle><h2 className="flex items-center gap-2"><Clock aria-hidden className="size-5" />{t("agingReport")}</h2></CardTitle>
    </CardHeader>
    <div className="divide-y">
      {groups.map(group => {
        const expanded = selected === group.key;
        const band = bands[group.key];
        const panel = "aging-" + group.key;
        const toggle = panel + "-toggle";
        return <div key={group.key}>
          <h3><button type="button" id={toggle} aria-expanded={expanded} aria-controls={panel}
            ref={expanded ? selectedButton : null} onClick={() => onSelect(expanded ? null : group.key)}
            className="group grid min-h-16 w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-6">
            <span className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <span className="text-sm font-semibold">{t(band.label)}</span>
              <span className="wrap-anywhere text-sm font-semibold tabular-nums">{money(group.totalAmount)}</span>
            </span>
            <ChevronDown aria-hidden className={`row-span-2 size-4 text-muted-foreground motion-safe:transition-transform ${expanded ? "rotate-180" : ""}`} />
            <span className="flex items-center gap-3">
              <span aria-hidden className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                <span className={`block h-full ${band.color}`} style={{ width: (total ? Number(group.totalAmount) / Number(total) * 100 : 0) + "%" }} />
              </span>
              <span className="text-xs text-muted-foreground">{t("groupCount", { count: group.count })}</span>
            </span>
          </button></h3>
          <div id={panel} role="region" aria-labelledby={toggle} hidden={!expanded} className="border-t bg-muted/30">
            {expanded && (group.count === 0 ? <p role="status" className="px-4 py-5 text-sm text-muted-foreground sm:px-6">{t("groupEmpty")}</p>
              : <ul className="divide-y">
                {group.invoices.map(invoice => <li key={invoice.id} className="space-y-2 p-4 sm:px-6">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                    <div className="min-w-0">
                      <Link href={"/dashboard/invoices/" + encodeURIComponent(invoice.id)}
                        className="wrap-anywhere text-sm font-semibold text-primary underline-offset-4 hover:underline">{invoice.invoiceNumber}</Link>
                      <p className="wrap-anywhere text-sm">{invoice.customerName}</p>
                    </div>
                    <p className="min-w-0 text-sm"><span className="block text-xs text-muted-foreground">{t("remainingBalance")}</span>
                      <strong className="wrap-anywhere tabular-nums">{money(invoice.remaining)}</strong></p>
                  </div>
                  <p className="text-sm text-muted-foreground">{t("dueOn")} <time dateTime={invoice.dueDate}>
                    {format.dateTime(new Date(invoice.dueDate), { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Jakarta" })}
                  </time></p>
                  {owner && <div className="flex flex-wrap gap-2">
                    <Button asChild variant="outline" size="sm" className="min-h-11"><Link href={agingPaymentHref(invoice.id, group.key, currency)}>{t("recordInstallment")}</Link></Button>
                    <Dialog>
                      <DialogTrigger asChild><Button variant="ghost" size="sm" className="min-h-11">{t("previewReminder")}</Button></DialogTrigger>
                      <DialogContent className="max-h-[85dvh] overflow-y-auto">
                        <DialogHeader>
                          <DialogTitle>{t("previewReminder")}</DialogTitle>
                          <DialogDescription className="wrap-anywhere">{invoice.invoiceNumber} · {invoice.customerName}</DialogDescription>
                        </DialogHeader>
                        <ReminderPreview invoice={{ id: invoice.id, currencyCode: currency, currencyMinorUnit: invoice.invoiceCurrencyMinorUnit ?? digits }} serverId={invoice.id} />
                      </DialogContent>
                    </Dialog>
                  </div>}
                </li>)}
              </ul>)}
          </div>
        </div>;
      })}
    </div>
  </Card>;
}
