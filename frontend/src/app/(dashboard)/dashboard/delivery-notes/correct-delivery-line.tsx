"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { generateId } from "@/lib/id";
import type { DeliveryNote } from "./confirm-delivery";
import type { SaveDelivery } from "./delivery-attempt";

export interface CorrectableLine {
  id: string; description: string; qty: number | string; unit: string; invoiceItemId: string | null; stockDeducted: number;
  corrections?: { id: string; previousQty: string; actualQty: string; stockRestored: number; reason: string; actorEmail: string; createdAt: string }[];
}

export function CorrectDeliveryLine({ item, note, save, saving }: {
  item: CorrectableLine; note: DeliveryNote; save: SaveDelivery; saving: boolean;
}) {
  const t = useTranslations("deliveryNotes"), common = useTranslations("common"), locale = useLocale();
  const history = item.corrections ?? [];
  const effectiveQty = Number(history[0]?.actualQty ?? item.qty);
  const netStock = item.stockDeducted - history.reduce((sum, row) => sum + row.stockRestored, 0);
  const [editing, setEditing] = useState(false);
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const actualQty = Number(quantity);
  const valid = quantity.trim() !== "" && Number.isFinite(actualQty) && actualQty >= 0 && actualQty < effectiveQty &&
    (!item.stockDeducted || Number.isInteger(actualQty)) && !!reason.trim();

  async function submit() {
    if (!valid || saving) return;
    await save({
      action: "correct", noteId: note.id, noteNumber: note.noteNumber, invoiceId: note.invoice.id,
      invoiceNumber: note.invoice.invoiceNumber, itemId: item.id, description: item.description, unit: item.unit,
      body: { actualQty, expectedQty: effectiveQty, reason: reason.trim(), requestId: generateId() },
    });
  }

  return <div className="space-y-2 text-sm">
    {history.length > 0 && <p className="font-medium">{t("correctedDelivery", { qty: effectiveQty, unit: item.unit })}</p>}
    <p className="text-muted-foreground">{item.stockDeducted ? t("deducted", { qty: netStock }) : t("noStock")}</p>
    {history.length > 0 && <details className="rounded-md border px-3 py-2">
      <summary className="cursor-pointer">{t("correctionHistory", { count: history.length })}</summary>
      <ol className="divide-y">{history.map(row => <li key={row.id} className="space-y-1 break-words py-2">
        <p>{row.previousQty} → {row.actualQty} {item.unit} · {t("restoredQty", { qty: row.stockRestored })}</p>
        <p>{row.reason}</p><p className="break-all text-xs text-muted-foreground">{row.actorEmail} · {new Date(row.createdAt).toLocaleString(locale, { timeZone: "Asia/Jakarta" })} WIB</p>
      </li>)}</ol>
    </details>}
    {editing ? <form className="space-y-3 rounded-md border p-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <label className="block">{t("actualDelivered")} ({item.unit})
        <Input type="number" min="0" step={item.stockDeducted ? "1" : "any"} value={quantity} onChange={e => setQuantity(e.target.value)} required />
      </label>
      <label className="block">{t("correctionReason")}
        <Input value={reason} maxLength={500} onChange={e => setReason(e.target.value)} required />
      </label>
      {valid && <p aria-live="polite">{t("restoredQty", { qty: item.stockDeducted ? effectiveQty - actualQty : 0 })}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!valid || saving}>{t("saveCorrection")}</Button>
        <Button type="button" variant="outline" disabled={saving} onClick={() => setEditing(false)}>{common("cancel")}</Button>
      </div>
    </form> : effectiveQty > 0 && <Button type="button" variant="outline" disabled={saving} onClick={() => {
      setQuantity(""); setReason(""); setEditing(true);
    }}>{t("correctDelivery")}</Button>}
  </div>;
}
