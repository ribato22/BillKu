"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { getDeliveryLines, type InvoiceLines } from "./confirm-delivery";

export function InvoiceDeliveryProgress({ invoiceId }: { invoiceId: string }) {
  const t = useTranslations("deliveryNotes"), common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<InvoiceLines>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setFailed(false); setLines(undefined);
    getDeliveryLines(invoiceId, controller.signal).then(result => {
      if (!controller.signal.aborted) setLines(result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, invoiceId, retry]);
  return <details className="rounded-xl border bg-card p-4 print:hidden" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t("invoiceDispatch")}</summary>
    {open && <div className="mt-3 space-y-3 text-sm">
      {failed ? <div role="alert">{t("loadError")} <Button variant="outline" onClick={() => setRetry(n => n + 1)}>{common("tryAgain")}</Button></div>
        : lines ? <ul className="divide-y">{lines.items.map(line => <li key={line.id} className="py-2">
            <p className="font-medium">{line.description}</p>
            <p>{t("invoiceDelivered", { qty: line.delivered, ordered: line.ordered, remaining: line.remaining })}</p>
          </li>)}</ul> : <p role="status">{common("loading")}</p>}
      <Link href={"/dashboard/delivery-notes?invoiceId=" + encodeURIComponent(invoiceId)} className="inline-flex min-h-11 items-center underline">{t("viewInvoiceNotes")}</Link>
    </div>}
  </details>;
}
