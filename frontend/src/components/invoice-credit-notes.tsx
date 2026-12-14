"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { formatMoney, toMinorUnits } from "@/lib/money";

interface CreditNote {
  id: string;
  creditNoteNumber: string;
  salesReturn?: { returnNumber: string } | null;
  reason: string;
  status: string;
  total: number;
}

export function InvoiceCreditNotes({ invoiceId, customerId, currencyCode, digits, available, notes, refresh, readOnly = false }: {
  invoiceId: string; customerId: string; currencyCode: string; digits: number; available: number;
  notes: CreditNote[]; readOnly?: boolean; refresh: () => Promise<void>;
}) {
  const t = useTranslations("billingLedger");
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const value = toMinorUnits(amount, digits);

  async function save(path: string, method: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(path, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.message || t("failed"));
      }
      setEditing(false);
      setAmount("");
      setReason("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("failed"));
    } finally {
      setBusy(false);
    }
  }

  if ((readOnly || available <= 0) && !notes.length) return null;
  return <Card className="print:hidden">
    <CardHeader className="flex flex-row items-center justify-between gap-2">
      <CardTitle>{t("credits")}</CardTitle>
      {!readOnly && available > 0 && !editing && <Button variant="outline" onClick={() => setEditing(true)}>{t("create")}</Button>}
    </CardHeader>
    <CardContent className="space-y-4">
      {editing && <form className="grid max-w-lg gap-3" onSubmit={event => {
        event.preventDefault();
        if (busy || !(value > 0 && value <= available) || !reason.trim()) return;
        void save("/credit-notes", "POST", {
          customerId, invoiceId, currencyCode, issueDate: new Date().toISOString(), reason: reason.trim(),
          items: [{ qty: 1, description: reason.trim(), unitPrice: value }],
        });
      }}>
        <label className="grid gap-1">{t("amount")} ({currencyCode})
          <Input type="number" min={10 ** -digits} step={10 ** -digits} max={available / 10 ** digits}
            value={amount} onChange={event => setAmount(event.target.value)} required />
        </label>
        <label className="grid gap-1">{t("reason")}
          <Input value={reason} onChange={event => setReason(event.target.value)} required />
        </label>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !reason.trim() || !(value > 0 && value <= available)}>{t("saveDraft")}</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t("close")}</Button>
        </div>
      </form>}
      {notes.map(note => <div key={note.id} className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <div><strong>{note.creditNoteNumber}</strong> · {formatMoney(Number(note.total), currencyCode, digits)}
          <p className="text-sm text-muted-foreground">{note.reason} · {t.has(note.status) ? t(note.status) : note.status}</p>
        </div>
        {!readOnly && ["draft", "issued"].includes(note.status) && available >= Number(note.total) && <Button disabled={busy} variant="outline"
          onClick={() => save(`/credit-notes/${note.id}/apply/${invoiceId}`, "POST")}>{t("apply")}</Button>}
        {!readOnly && !note.salesReturn && note.status === "applied" && <Button disabled={busy} variant="outline" onClick={() => {
          if (window.confirm(t("reverseConfirm"))) void save(`/credit-notes/${note.id}`, "PATCH", { status: "cancelled" });
        }}>{t("reverse")}</Button>}
      </div>)}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>;
}
