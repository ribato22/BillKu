"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import CandidatePicker from "./candidate-picker";
import { base, money, type BankEntry, type Candidate } from "./reconciliation";

export default function MatchDialog({ entry, onClose, onMatched, onRefresh, onStale }: {
  entry: BankEntry; onClose: () => void; onMatched: (existing: boolean) => void; onRefresh: () => void; onStale: () => void;
}) {
  const t = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const locale = useLocale();
  const [chosen, setChosen] = useState<Candidate | null>(null);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [saveExcess, setSaveExcess] = useState(false);
  const preview = useRef<HTMLHeadingElement>(null);
  const id = locale === "id";
  const needsReview = Boolean(chosen?.excess);
  const canConfirm = !!chosen && !saving && (!needsReview || (saveExcess && !!chosen.reviewVersion));
  useEffect(() => { if (needsReview) preview.current?.focus(); }, [needsReview]);
  const path = base + "/" + encodeURIComponent(entry.id);
  const amount = money(entry.amount, entry, locale);

  async function confirm() {
    if (!canConfirm || !chosen) return;
    setSaving(true);
    setUncertain(false);
    try {
      const response = await authService.fetchWithAuth(path + "/confirm", {
        method: "POST", body: JSON.stringify({ invoiceId: chosen.id, expectedVersion: entry.version,
          ...(chosen.paymentId && { paymentId: chosen.paymentId }),
          ...(needsReview && { saveExcess, expectedRemaining: chosen.remaining, reviewVersion: chosen.reviewVersion }),
        }),
      });
      if ([400, 404, 409, 422].includes(response.status)) {
        onStale();
        return;
      }
      if (!response.ok) throw new Error();
      onMatched(chosen.kind === "payment");
    } catch {
      setUncertain(true);
      onRefresh();
    } finally {
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent showCloseButton={false} className="flex max-h-[90dvh] flex-col overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{t("select")}</DialogTitle>
        <DialogDescription className="break-words">{t("transactionContext", { amount, account: entry.account, reference: entry.reference })}</DialogDescription>
      </DialogHeader>
      {chosen?.excess ? <section className="min-w-0 space-y-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <h3 ref={preview} tabIndex={-1} className="font-semibold outline-none">{id ? "Tinjau kelebihan bayar" : "Review overpayment"}</h3>
          <Button variant="link" type="button" disabled={saving || uncertain} className="px-0"
            onClick={() => { setChosen(null); setSaveExcess(false); }}>{id ? "Ganti faktur" : "Change invoice"}</Button>
        </div>
        <div className="space-y-3 rounded-lg border p-3">
          <p className="break-words font-medium">{chosen.invoiceNumber} · {chosen.customerName}</p>
          <dl className="space-y-2 tabular-nums">
            <div className="flex flex-wrap justify-between gap-x-2"><dt>{id ? "Transfer masuk" : "Incoming transfer"}</dt><dd>{amount}</dd></div>
            <div className="flex flex-wrap justify-between gap-x-2"><dt>{id ? "Pelunasan faktur" : "Applied to invoice"}</dt>
              <dd>{money(chosen.remaining, chosen, locale)}</dd></div>
            <div className="flex flex-wrap justify-between gap-x-2 border-t pt-2 font-semibold"><dt>{id ? "Tambahan saldo pelanggan" : "Added customer credit"}</dt>
              <dd>{money(chosen.excess, chosen, locale)}</dd></div>
          </dl>
        </div>
        <label className="flex cursor-pointer items-start gap-3 py-2">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={saveExcess} disabled={saving || uncertain}
            onChange={event => setSaveExcess(event.target.checked)} />
          {id ? "Lunasi faktur dan simpan kelebihan sebagai saldo pelanggan ini." : "Settle the invoice and save the excess as credit for this customer."}
        </label>
      </section> : <CandidatePicker path={path} disabled={saving} selected={chosen}
        onSelect={item => { setChosen(item); setUncertain(false); }} />}
      {chosen && !needsReview && <p role="status" className="border-l-2 border-primary pl-3 text-sm">
        {t(chosen.kind === "payment" ? "linkHint" : "postHint", { invoice: chosen.invoiceNumber, amount })}
      </p>}
      {uncertain && <p className="text-sm text-destructive" role="alert">{t("uncertain")}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{common("cancel")}</Button>
        <Button type="button" disabled={!canConfirm} onClick={confirm}>
          {saving ? t("saving") : t(chosen?.kind === "payment" ? "confirmExisting" : "confirm")}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
