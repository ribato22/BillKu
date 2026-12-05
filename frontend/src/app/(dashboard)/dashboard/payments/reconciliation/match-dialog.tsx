"use client";

import { useState } from "react";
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
  const path = base + "/" + encodeURIComponent(entry.id);
  const amount = money(entry.amount, entry, locale);

  async function confirm() {
    if (!chosen || saving) return;
    setSaving(true);
    setUncertain(false);
    try {
      const response = await authService.fetchWithAuth(path + "/confirm", {
        method: "POST", body: JSON.stringify({ invoiceId: chosen.id, expectedVersion: entry.version, ...(chosen.paymentId && { paymentId: chosen.paymentId }) }),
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
      <CandidatePicker path={path} disabled={saving} selected={chosen}
        onSelect={item => { setChosen(item); setUncertain(false); }} />
      {chosen && <p role="status" className="border-l-2 border-primary pl-3 text-sm">
        {t(chosen.kind === "payment" ? "linkHint" : "postHint", { invoice: chosen.invoiceNumber, amount })}
      </p>}
      {uncertain && <p className="text-sm text-destructive" role="alert">{t("uncertain")}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{common("cancel")}</Button>
        <Button type="button" disabled={!chosen || saving} onClick={confirm}>
          {saving ? t("saving") : t(chosen?.kind === "payment" ? "confirmExisting" : "confirm")}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
