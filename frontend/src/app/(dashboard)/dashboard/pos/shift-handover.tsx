"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { useLocale } from "next-intl";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { InvoiceCurrency } from "@/components/use-business-currency";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney } from "@/lib/money";
import { shiftTime, type Shift } from "./types";

const handover = z.object({
  id: z.string().min(1),
  closingCash: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).nullable(),
  closedAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
}).nullable();

export type StartShift = (amount: number, drawerAccountId?: string, previousSessionId?: string, openingReason?: string) => void;

export function OpeningHandover({ drawer, revision, currency, amount, start, disabled }: {
  drawer?: string; revision: number; currency: InvoiceCurrency | null; amount: number; start: StartShift; disabled: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ revision: number; retry: number; occupied?: boolean; data?: z.infer<typeof handover> }>();
  const [note, setNote] = useState<{ id: string; text: string }>();
  useEffect(() => {
    if (!drawer) return;
    const controller = new AbortController();
    const scope = authService.getCacheScope();
    const active = () => !controller.signal.aborted && authService.getCacheScope() === scope;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    authService.fetchWithAuth("/pos/sessions/handover?drawerAccountId=" + encodeURIComponent(drawer), {
      signal, cache: "no-store",
    }).then(async res => {
      if (!res.ok) {
        if (active()) setResult({ revision, retry, occupied: res.status === 409 });
        return;
      }
      const data = handover.parse((await res.json()).data);
      if (active()) setResult({ revision, retry, data });
    }).catch(() => { if (active()) setResult({ revision, retry }); });
    return () => controller.abort();
  }, [drawer, revision, retry]);

  const current = result?.revision === revision && result.retry === retry;
  const previous = current && drawer ? result.data : undefined;
  const diff = previous?.closingCash != null && Number.isSafeInteger(amount) ? BigInt(amount) - BigInt(previous.closingCash) : null;
  const mismatch = diff != null && diff !== BigInt(0);
  const reason = note && note.id === previous?.id ? note.text : "";
  const waiting = !!drawer && previous === undefined;
  return <>
    {waiting && (!current ? <p role="status" className="text-sm">{t("Memeriksa serah terima…", "Checking handover…")}</p> :
      <div className="space-y-2 text-sm">
        <p role="alert" className="text-destructive">{result.occupied
          ? t("Laci masih dipakai. Periksa lagi setelah sif sebelumnya ditutup.", "Drawer in use. Check again after the previous shift closes.")
          : t("Serah terima gagal dimuat.", "Could not load the handover.")}</p>
        <Button variant="outline" onClick={() => setRetry(value => value + 1)}>{t("Periksa lagi", "Check again")}</Button>
      </div>)}
    {previous && currency && <div className="bk-perforation grid gap-2 pt-3 text-sm wrap-anywhere">
      <p className="text-muted-foreground">{shiftTime(previous.closedAt, locale)}</p>
      <div className="flex flex-wrap justify-between gap-2">
        <span>{t("Uang akhir sif sebelumnya", "Previous closing cash")}</span>
        <strong className="bk-amount">{previous.closingCash == null ? "—" : formatMoney(previous.closingCash, currency.code, currency.minorUnit)}</strong>
      </div>
      {previous.closingCash != null && <div aria-live="polite" className="flex flex-wrap justify-between gap-2">
        <span>{t("Selisih awal", "Opening difference")}</span>
        <strong className="bk-amount">{diff == null ? "—" : formatMoney(String(diff), currency.code, currency.minorUnit)}</strong>
      </div>}
      {mismatch && <label className="grid gap-1 font-medium">{t("Alasan selisih awal", "Reason for opening difference")}
        <Input required maxLength={500} value={reason} disabled={disabled}
          onChange={e => setNote({ id: previous.id, text: e.target.value })} />
      </label>}
    </div>}
    <Button className="w-full" disabled={disabled || waiting || !Number.isSafeInteger(amount) || (mismatch && !reason.trim())}
      onClick={() => start(amount, drawer, previous?.id, mismatch ? reason.trim() : undefined)}>
      {t("Buka sif", "Open shift")}<ArrowRight aria-hidden />
    </Button>
  </>;
}

export function ShiftReview({ shift, onSaved, reload }: {
  shift: Shift; onSaved: (updated: Shift) => void; reload: () => void;
}) {
  const locale = useLocale();
  const { role, business } = useAuth();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const writing = useRef(false);
  const attempt = useRef<{ requestId: string; reason: string } | null>(null);
  const reason = note.trim();
  async function save() {
    if (writing.current || !reason || role !== "owner" || !business || authService.getCacheScope() !== business.id) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    if (attempt.current?.reason !== reason) attempt.current = { reason, requestId: generateId() };
    try {
      const res = await authService.fetchWithAuth("/pos/sessions/" + shift.id + "/review", {
        method: "POST", signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ ...attempt.current, expectedVersion: shift.shiftVersion }),
      });
      if (!res.ok) throw Error("Unconfirmed");
      const updated: Shift = (await res.json()).data;
      if (updated?.id !== shift.id || !updated.review || updated.needsReview) throw Error("Unconfirmed");
      onSaved(updated);
    } catch {
      setFailed(true);
      reload();
    } finally {
      setBusy(false);
      writing.current = false;
    }
  }
  if (role !== "owner" || !shift.closedAt) return null;
  if (!shift.needsReview) return shift.review && <div role="status" className="space-y-1">
    <p className="font-semibold text-primary">{t("Selisih selesai", "Difference resolved")}</p>
    <p>{shift.review.reason}</p>
    <p className="text-xs text-muted-foreground">{shift.review.actorName} · {shiftTime(shift.review.at, locale)}</p>
  </div>;
  return <div className="bk-perforation grid grid-cols-1 gap-2 pt-3">
    <label className="grid gap-1 font-medium">{t("Catatan penyelesaian", "Resolution note")}
      <Input required maxLength={500} value={note} disabled={busy} onChange={e => setNote(e.target.value)} />
    </label>
    <p className="text-muted-foreground">{t("Periksa selisih bersama kasir. Catatan ini tidak mengubah saldo kas.",
      "Check the difference with the cashier. This note does not change cash balances.")}</p>
    {failed && <p role="alert" className="text-destructive">{t("Penyelesaian belum terkonfirmasi. Periksa riwayat sebelum mencoba lagi.",
      "Resolution not confirmed. Check the shift history before retrying.")}</p>}
    <Button disabled={busy || !reason} onClick={save}>{t("Selesaikan selisih", "Resolve difference")}</Button>
  </div>;
}
