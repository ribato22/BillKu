"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { generateId } from "@/lib/id";
import { SubmissionActions } from "@/components/submission-actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney, toMinorUnits } from "@/lib/money";
import { creditStatus, readCreditAttempt, sendCredit, type CreditAttempt } from "./credit-note-attempt";

interface CreditNote {
  id: string;
  creditNoteNumber: string;
  salesReturn?: { returnNumber: string } | null;
  reason: string;
  status: string;
  total: number;
}

type Props = {
  invoiceId: string; customerId: string; currencyCode: string; digits: number; available: number;
  notes: CreditNote[]; readOnly?: boolean; refresh: () => Promise<void>;
};

export function InvoiceCreditNotes(props: Props) {
  const { user, business, role } = useAuth();
  if (!user || !business) return null;
  const storageKey = `credit-note:${business.id}:${user.id}:${props.invoiceId}`;
  return <Credits key={storageKey} {...props} storageKey={storageKey} readOnly={props.readOnly || role !== "owner"} />;
}

function Credits({ invoiceId, customerId, currencyCode, digits, available, notes, refresh, readOnly, storageKey }: Props & { storageKey: string }) {
  const t = useTranslations("billingLedger");
  const id = useLocale() === "id";
  const { isOnline } = useSync();
  const sending = useRef(false);
  const [pending, setPending] = useState(() => readOnly ? null : readCreditAttempt(storageKey, invoiceId));
  const [missing, setMissing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const value = toMinorUnits(amount, digits);

  useEffect(() => {
    if (readOnly) return;
    // A second tab can finish the same draft before this form is submitted.
    // Follow its reference until it is resolved, then reload the invoice.
    function onStorage(event: StorageEvent) {
      if (event.key !== storageKey || sending.current) return;
      const other = readCreditAttempt(storageKey, invoiceId);
      setMissing(false);
      setError("");
      setEditing(false);
      setPending(other);
      if (!event.newValue && !other) void refresh();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [invoiceId, readOnly, refresh, storageKey]);

  async function finish(attempt: CreditAttempt) {
    clearSubmission(storageKey, attempt);
    setPending(readCreditAttempt(storageKey, invoiceId));
    setMissing(false);
    setEditing(false);
    setAmount("");
    setReason("");
    if (attempt.action !== "create") void refreshReminderLedger().catch(() => {});
    await refresh();
  }

  async function check(discard: boolean) {
    if (sending.current || !pending || !navigator.onLine || readOnly) return;
    sending.current = true;
    setBusy(true);
    setError("");
    setMissing(false);
    try {
      const status = await creditStatus(pending, invoiceId);
      if (status === "missing" && !discard) {
        setMissing(true);
        return;
      }
      if (status === "deleted") toast.info(id ? "Nota kredit sudah dihapus atau dibatalkan." : "The credit note was deleted or cancelled.");
      await finish(pending);
    } catch {
      setError(id ? "Status belum dapat diperiksa." : "Unable to check the status.");
    } finally { sending.current = false; setBusy(false); }
  }

  async function save(attempt: CreditAttempt) {
    if (sending.current || !navigator.onLine || readOnly || (pending && (!missing || pending !== attempt))) return;
    if (attempt.action === "create" && (attempt.body.customerId !== customerId || attempt.body.currencyCode !== currencyCode ||
      attempt.body.items[0].unitPrice > available)) {
      setError(id ? "Faktur berubah. Periksa kembali sebelum membuat nota kredit." : "The invoice changed. Review it before creating a credit note.");
      return;
    }
    if (!retainSubmission(storageKey, attempt, pending ? "resume" : "new")) {
      const saved = readCreditAttempt(storageKey, invoiceId);
      setPending(saved);
      setMissing(false);
      if (pending || saved) {
        setEditing(false);
        await refresh();
      } else setError(id ? "Periksa penyimpanan peramban sebelum menyimpan." : "Check browser storage before saving.");
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    setMissing(false);
    try {
      const response = await sendCredit(attempt, invoiceId);
      const result = await response.json().catch(() => null);
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        clearSubmission(storageKey, attempt);
        setPending(readCreditAttempt(storageKey, invoiceId));
        const message = typeof result?.message === "string" ? result.message : t("failed");
        if (attempt.action === "create") setError(message);
        else { toast.error(message); await refresh(); }
        return;
      }
      const data = result?.data;
      if (!response.ok || (attempt.action === "apply"
        ? result?.creditNoteId !== attempt.noteId || result.invoiceId !== invoiceId
        : data?.invoiceId !== invoiceId || !data.id ||
          (attempt.action === "reverse" && (data.id !== attempt.noteId || data.status !== "cancelled")))) throw new Error();
      await finish(attempt);
    } catch {
      setEditing(false);
      setPending(attempt);
    } finally { sending.current = false; setBusy(false); }
  }

  if ((readOnly || available <= 0) && !notes.length && !pending) return null;
  return <Card className="print:hidden">
    <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
      <CardTitle>{t("credits")}</CardTitle>
      {!readOnly && !pending && available > 0 && !editing && <Button disabled={busy} variant="outline" onClick={() => setEditing(true)}>{t("create")}</Button>}
    </CardHeader>
    <CardContent className="space-y-4">
      {pending && <div className="min-w-0 space-y-2 rounded-md border p-3 text-sm wrap-anywhere">
        <p className="font-medium">{t(pending.action)} · {pending.action === "create"
          ? formatMoney(pending.body.items[0].unitPrice, pending.body.currencyCode, digits)
          : pending.number + " · " + formatMoney(pending.amount, currencyCode, digits)}</p>
        {pending.action === "create" && <p>{pending.body.reason}</p>}
        <p role="alert">{error || (missing
          ? id ? "Perubahan belum ditemukan. Periksa rincian sebelum mengirim ulang." : "Change not found. Review the details before resending."
          : id ? "Hasil belum diketahui. Periksa penyimpanan sebelum mengirim ulang." : "Save not confirmed. Check the status before resending.")}</p>
        <div className="flex flex-wrap gap-2">
          <SubmissionActions label={id ? "Periksa penyimpanan" : "Check save"} disabled={busy || !isOnline}
            missing={missing} check={check} resend={() => save(pending)} />
        </div>
      </div>}
      {editing && <form className="grid max-w-lg gap-3" onSubmit={event => {
        event.preventDefault();
        if (busy || !(value > 0 && value <= available) || !reason.trim()) return;
        void save({ action: "create", body: {
          requestId: generateId(), customerId, invoiceId, currencyCode, issueDate: new Date().toISOString(), reason: reason.trim(),
          items: [{ qty: 1, description: reason.trim(), unitPrice: value }],
        } });
      }}>
        <label className="grid gap-1">{t("amount")} ({currencyCode})
          <Input type="number" min={10 ** -digits} step={10 ** -digits} max={available / 10 ** digits}
            value={amount} onChange={event => setAmount(event.target.value)} required />
        </label>
        <label className="grid gap-1">{t("reason")}
          <Input value={reason} onChange={event => setReason(event.target.value)} required />
        </label>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !isOnline || !reason.trim() || !(value > 0 && value <= available)}>{t("saveDraft")}</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t("close")}</Button>
        </div>
      </form>}
      {notes.map(note => <div key={note.id} className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <div className="min-w-0 wrap-anywhere"><strong>{note.creditNoteNumber}</strong> · {formatMoney(Number(note.total), currencyCode, digits)}
          <p className="text-sm text-muted-foreground">{note.reason} · {t.has(note.status) ? t(note.status) : note.status}</p>
        </div>
        {!readOnly && !pending && ["draft", "issued"].includes(note.status) && available >= Number(note.total) && <Button disabled={busy || !isOnline} variant="outline"
          onClick={() => save({ action: "apply", noteId: note.id, number: note.creditNoteNumber, amount: Number(note.total) })}>{t("apply")}</Button>}
        {!readOnly && !pending && !note.salesReturn && note.status === "applied" && <Button disabled={busy || !isOnline} variant="outline" onClick={() => {
          if (window.confirm(t("reverseConfirm"))) void save({ action: "reverse", noteId: note.id, number: note.creditNoteNumber, amount: Number(note.total) });
        }}>{t("reverse")}</Button>}
      </div>)}
      {error && !pending && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>;
}
