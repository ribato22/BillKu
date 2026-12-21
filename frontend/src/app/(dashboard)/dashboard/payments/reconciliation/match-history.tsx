"use client";

import { useRef, useState } from "react";
import { History, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { base, money, pageSize, Pagination, useLedgerPage, type AllocationEffect, type BankEntry } from "./reconciliation";

type ReceiptEffect = "cancel" | "cancelled" | "keep" | "create";
interface MatchEvent {
  id: string;
  createdAt: string;
  actorEmail: string;
  action: "match" | "move" | "relink" | "unlink" | "correct" | "allocate" | "reallocate" | "unallocate" |
    "linkReceipts" | "unlinkReceipts" | "linkPos" | "unlinkPos";
  posFee?: number | string;
  posReceipts?: string[];
  posRefunds?: string[];
  posRefundTotal?: number | string;
  recordKind?: string;
  lines?: AllocationEffect[];
  excess?: number;
  currencyMinorUnit?: number;
  sourceInvoiceNumber: string | null;
  targetInvoiceNumber: string | null;
  sourceRecordLabel?: string | null;
  targetRecordLabel?: string | null;
  sourceReceiptEffect: ReceiptEffect | null;
  targetReceiptEffect: ReceiptEffect | null;
  reason: string | null;
}

function InvoiceChange({ label, number, receipt }: { label: string; number: string | null; receipt: ReceiptEffect | null }) {
  const t = useTranslations("bankHistory");
  return <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="break-words font-medium">{number ?? t("unknownInvoice")}</dd>
    {receipt && <dd className="text-xs text-muted-foreground">{t("receipt." + receipt)}</dd>}
  </div>;
}

function HistoryContent({ entry }: { entry: BankEntry }) {
  const t = useTranslations("bankHistory");
  const bank = useTranslations("bankReconciliation");
  const records = useTranslations("bankRecords");
  const common = useTranslations("common");
  const locale = useLocale();
  const title = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const path = base + "/" + encodeURIComponent(entry.id) + "/history?page=" + page + "&pageSize=" + pageSize;
  const result = useLedgerPage<MatchEvent>(path, revision);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  return <DialogContent showCloseButton={false} className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
    onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}>
    <DialogHeader className="shrink-0 flex-row items-start justify-between gap-3 border-b px-4 py-3 text-left sm:px-6">
      <div className="min-w-0 space-y-1">
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">{t("title")}</DialogTitle>
        <DialogDescription className="break-words">{bank(entry.direction === "outgoing" ? "outgoingContext" : "transactionContext", {
          amount: money(entry.amount, entry, locale), account: entry.account, reference: entry.reference,
        })}</DialogDescription>
      </div>
      <DialogClose asChild><Button type="button" size="icon" variant="ghost" className="size-11 shrink-0" aria-label={common("close")}><X aria-hidden="true" /></Button></DialogClose>
    </DialogHeader>
    <div className="min-h-0 overflow-y-auto px-4 py-4 text-sm sm:px-6">
      {!result ? <p role="status" className="text-muted-foreground">{bank("loading")}</p>
        : result.error ? <div className="space-y-2"><p role="alert">{t("loadError")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => setRevision(current => current + 1)}>{t("retry")}</Button></div>
        : !result.total ? <p role="status" className="text-muted-foreground">{t("empty")}</p>
        : <ol aria-label={t("events")} className="space-y-4">
          {result.data.map(event => <li key={event.id} className="space-y-2 border-l-2 border-primary/35 pl-3">
            <div>
              <h3 className="font-semibold">{event.action === "linkPos" ?
                (locale === "id" ? "Pencairan kasir ditautkan" : "POS settlement linked") :
                event.action === "unlinkPos" ? (locale === "id" ? "Tautan pencairan kasir dilepas" : "POS settlement unlinked") :
                t(event.sourceRecordLabel && event.action === "unlink" ? "recordUnlinked" : "action." + event.action)}</h3>
              <p className="break-words text-xs text-muted-foreground">
                <time dateTime={event.createdAt}>{dates.format(new Date(event.createdAt))}</time> · {event.actorEmail}
              </p>
            </div>
            <dl className="grid gap-2 sm:grid-cols-2">
              {!!event.posReceipts?.length && <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">{locale === "id" ? "Struk kasir" : "POS receipts"}</dt>
                <dd className="bk-code text-xs">{event.posReceipts.join(" · ")}</dd>
              </div>}
              {!!event.posRefunds?.length && event.posRefundTotal != null && <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">{event.action === "unlinkPos" ?
                  locale === "id" ? "Tautan refund dilepas" : "Refunds unlinked" :
                  locale === "id" ? "Potongan refund QRIS" : "QRIS refunds deducted"}</dt>
                <dd className="bk-amount">{money(event.posRefundTotal, entry, locale)}</dd>
                <dd className="bk-code wrap-anywhere text-xs">{event.posRefunds.join(" · ")}</dd>
              </div>}
              {event.posFee != null && <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{event.action === "unlinkPos" ?
                  locale === "id" ? "Biaya yang dibatalkan" : "Fee reversed" :
                  locale === "id" ? "Biaya pencairan" : "Settlement fee"}</dt>
                <dd className="bk-amount">{money(event.posFee, entry, locale)}</dd>
              </div>}
              {event.lines?.map(line => <div key={line.invoiceNumber} className="min-w-0 space-y-0.5 break-words">
                <dt className="font-medium">{line.invoiceNumber}</dt>
                <dd className="tabular-nums">{money(line.previousAmount, entry, locale)} → {money(line.amount, entry, locale)}</dd>
                {!!(line.previousExcess || line.excess) && <dd className="tabular-nums">
                  {locale === "id" ? "Saldo pelanggan" : "Customer credit"} · {money(line.previousExcess ?? 0, entry, locale)} → {money(line.excess ?? 0, entry, locale)}
                </dd>}
                <dd className="text-xs text-muted-foreground">{t("receipt." + line.receiptEffect)}</dd>
              </div>)}
              {event.sourceRecordLabel ? <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t("sourceRecord")}</dt>
                <dd className="break-words font-medium">{event.recordKind === "posRefund" && records("posRefund") + " · "}{event.sourceRecordLabel}</dd>
              </div> : (event.sourceInvoiceNumber || event.sourceReceiptEffect || ["move", "relink", "unlink"].includes(event.action)) &&
                <InvoiceChange label={t("source")} number={event.sourceInvoiceNumber} receipt={event.sourceReceiptEffect} />}
              {event.targetRecordLabel ? <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t("targetRecord")}</dt>
                <dd className="break-words font-medium">{event.recordKind === "posRefund" && records("posRefund") + " · "}{event.targetRecordLabel}</dd>
              </div> : (event.targetInvoiceNumber || event.targetReceiptEffect || ["match", "move", "relink"].includes(event.action)) &&
                <InvoiceChange label={t("target")} number={event.targetInvoiceNumber} receipt={event.targetReceiptEffect} />}
              {!!event.excess && event.currencyMinorUnit != null && <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">{locale === "id" ? "Tambahan saldo pelanggan" : "Added customer credit"}</dt>
                <dd className="break-words font-medium tabular-nums">{money(event.excess, {
                  currencyCode: entry.currencyCode, currencyMinorUnit: event.currencyMinorUnit,
                }, locale)}</dd>
              </div>}
              {event.reason && <div className="min-w-0 sm:col-span-2"><dt className="text-xs text-muted-foreground">{t("reason")}</dt>
                <dd className="whitespace-pre-wrap break-words">{event.reason}</dd></div>}
            </dl>
          </li>)}
        </ol>}
    </div>
    {result && result.total > pageSize && <div className="shrink-0 border-t px-4 py-2 sm:px-6">
      <Pagination total={result.total} page={page} onPage={next => { title.current?.focus(); setPage(next); }} />
    </div>}
  </DialogContent>;
}

export default function MatchHistory({ entry }: { entry: BankEntry }) {
  const t = useTranslations("bankHistory");
  const [open, setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button type="button" variant="link" size="sm" className="min-h-11 px-0 text-muted-foreground">
      <History aria-hidden="true" />{t("open")}
    </Button></DialogTrigger>
    {open && <HistoryContent entry={entry} />}
  </Dialog>;
}
