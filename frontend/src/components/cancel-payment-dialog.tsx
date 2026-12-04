"use client";

import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import type { HistoryPayment } from "@/lib/payment-history";

export function CancelPaymentDialog({ payment, online, onClose, onSaved }: {
  payment: HistoryPayment; online: boolean; onClose: () => void; onSaved: () => void;
}) {
  const t = useTranslations("payments");
  const tc = useTranslations("common");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !online || !navigator.onLine || !reason.trim()) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const path = "/invoices/" + encodeURIComponent(payment.invoiceId) + "/payments/" + encodeURIComponent(payment.id) + "/cancel";
      const response = await authService.fetchWithAuth(path, {
        method: "POST", body: JSON.stringify({ reason: reason.trim() }),
      });
      if (!response.ok) throw new Error("Payment cancellation unavailable");
      toast.success(t("cancelSuccess"));
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t("cancelPayment")}</DialogTitle>
        <DialogDescription>{t("cancelDescription", {
          amount: formatMoney(payment.amount, payment.currencyCode, payment.currencyMinorUnit), invoice: payment.invoiceNumber,
        })}</DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="payment-cancel-reason">{t("cancelReason")}</Label>
          <Textarea id="payment-cancel-reason" required autoFocus maxLength={500} value={reason} disabled={saving}
            onChange={event => setReason(event.target.value)} />
        </div>
        {!online && <p role="alert" className="text-sm">{t("cancelOffline")}</p>}
        {failed && <p role="alert" className="text-sm text-destructive">{t("cancelError")}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{tc("back")}</Button>
          <Button type="submit" variant="destructive" disabled={saving || !online || !reason.trim()}>{t("confirmCancellation")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
