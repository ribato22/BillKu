"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { authService } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CorrectDeliveryLine, type CorrectableLine } from "./correct-delivery-line";

export interface InvoiceLines {
  status: string;
  customer: { name: string; address?: string };
  items: { id: string; description: string; ordered: string; delivered: string; remaining: string;
    product: { id: string; name: string; unit: string; currentStock: number; trackStock: boolean } | null }[];
}

export interface DeliveryNote {
  id: string; noteNumber: string; deliveryDate: string; recipient: string; confirmedAt: string | null;
  invoice: { id: string; invoiceNumber: string };
  items: CorrectableLine[];
}

export async function getDeliveryLines(id: string, signal?: AbortSignal): Promise<InvoiceLines> {
  const response = await authService.fetchWithAuth("/delivery-notes/invoice/" + encodeURIComponent(id) + "/lines", { signal, cache: "no-store" });
  if (!response.ok) throw Error("Unable to load delivery items");
  return (await response.json()).data;
}

export function ConfirmDelivery({ note, close, completed, updateNote }: { note: DeliveryNote; close: () => void; completed: () => void; updateNote: (note: DeliveryNote) => void }) {
  const t = useTranslations("deliveryNotes"), common = useTranslations("common");
  const [invoice, setInvoice] = useState<InvoiceLines>();
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (note.confirmedAt) return;
    const controller = new AbortController();
    getDeliveryLines(note.invoice.id, controller.signal).then(setInvoice).catch(() => {
      if (!controller.signal.aborted) setError(t("loadError"));
    });
    return () => controller.abort();
  }, [note.invoice.id, note.confirmedAt, retry, t]);
  const manual = note.items.filter(item => !item.invoiceItemId);
  const ready = invoice && invoice.status !== "draft" && manual.every(item => choices[item.id]) && !saving;
  async function confirm() {
    if (!ready) return;
    setSaving(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth("/delivery-notes/" + encodeURIComponent(note.id) + "/confirm", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ matches: manual.map(item => ({ deliveryItemId: item.id, invoiceItemId: choices[item.id] === "none" ? null : choices[item.id] })) }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw Error(typeof failure?.message === "string" ? failure.message : t("confirmError"));
      }
      completed();
    } catch (failure) { setError(failure instanceof Error ? failure.message : t("confirmError")); }
    finally { setSaving(false); }
  }
  return <Dialog open onOpenChange={open => { if (!open && !saving) close(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader><DialogTitle>{note.confirmedAt ? t("confirmed") : t("confirmDelivery")}</DialogTitle>
        <DialogDescription>{note.noteNumber} · {note.invoice.invoiceNumber} · {note.recipient}</DialogDescription></DialogHeader>
      {invoice?.status === "draft" && <p role="alert">{t("issueFirst")}</p>}
      {!note.confirmedAt && !invoice && !error && <p role="status">{common("loading")}</p>}
      <ul className="divide-y">{note.items.map(item => {
        const line = invoice?.items.find(row => row.id === (item.invoiceItemId ?? choices[item.id]));
        return <li key={item.id} className="space-y-2 py-3">
          <p className="break-words font-medium">{item.description} · {item.qty} {item.unit}</p>
          {!note.confirmedAt && !item.invoiceItemId && invoice && <label className="block text-sm">
            {t("matchLine")}<select className="mt-1 block h-11 w-full rounded-md border bg-background px-2" value={choices[item.id] ?? ""}
              onChange={e => setChoices({ ...choices, [item.id]: e.target.value })}>
              <option value="">{t("chooseLine")}</option>
              {invoice.items.map((row, i) => <option key={row.id} value={row.id}>{i + 1}. {row.description} · {t("remainingQty", { qty: row.remaining })}</option>)}
              <option value="none">{t("textOnly")}</option>
            </select></label>}
          {note.confirmedAt ? <CorrectDeliveryLine item={item} noteId={note.id} updateNote={updateNote} saving={saving} setSaving={setSaving} />
            : line && <p className="text-sm text-muted-foreground">{t("remainingQty", { qty: line.remaining })} · {line.product?.trackStock
              ? t("stockImpact", { stock: line.product.currentStock, qty: item.qty, unit: line.product.unit }) : t("noStock")}</p>}
        </li>;
      })}</ul>
      {!note.confirmedAt && invoice && <p className="text-sm text-muted-foreground">{t("confirmHelp")}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={close}>{note.confirmedAt ? common("close") : common("cancel")}</Button>
        {error && !invoice && <Button onClick={() => { setError(""); setRetry(i => i + 1); }}>{common("tryAgain")}</Button>}
        {!note.confirmedAt && invoice && <Button disabled={!ready} onClick={confirm}>{t("confirmDelivery")}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
