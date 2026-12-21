"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import { receiptDate } from "@/lib/receipts";
import type { HistoryPayment } from "@/lib/payment-history";
import { clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { ManualCorrectionDialog } from "./manual-correction-dialog";
import {
  checkCorrection, correctionAttempt, correctionKey, correctionPath, readCorrection, readResult,
  type CorrectionResult, type ManualCorrectionAttempt,
} from "./manual-correction-attempt";

type Pending = { status: "checking" | "saving" | "uncertain" | "missing"; item: ManualCorrectionAttempt };
type State = Pending | Exclude<CorrectionResult, { status: "missing" }> | { status: "rejected" | "invalid" };

export function ManualCorrectionFlow({ scope, payment, close, refresh, block }: {
  scope: string; payment: HistoryPayment | null; close: () => void; refresh: () => void;
  block: (busy: boolean) => void;
}) {
  const locale = useLocale();
  const methods = useTranslations("paymentReceipt.methods");
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const { isOnline } = useSync();
  const key = correctionKey(scope);
  const business = scope.split(":")[0];
  const [state, setState] = useState<State | null>(null);
  const running = useRef(false);
  const banner = useRef<HTMLElement>(null);

  const run = useCallback(async (item: ManualCorrectionAttempt, write: boolean) => {
    if (running.current || authService.getCacheScope() !== business) return;
    running.current = true;
    block(true);
    setState({ item, status: write ? "saving" : "checking" });
    try {
      let result: CorrectionResult;
      if (write) {
        const response = await authService.fetchWithAuth(correctionPath(item), {
          method: "POST", body: JSON.stringify(item.body),
        });
        if ([400, 403, 404, 409, 422].includes(response.status)) {
          // A second tab could already have saved this request. Resolve its
          // reference before treating any rejection as final.
          result = await checkCorrection(item);
          if (result.status === "missing") {
            clearSubmission(key, item);
            setState({ status: "rejected" });
            block(false);
            refresh();
            return;
          }
        } else {
          if (!response.ok) throw Error("Unconfirmed");
          result = readResult((await response.json()).data, item);
        }
      } else {
        result = await checkCorrection(item);
      }
      if (authService.getCacheScope() !== business) return;
      if (result.status === "missing") {
        setState({ item, status: "missing" });
      } else {
        clearSubmission(key, item);
        setState(result);
        block(false);
        refresh();
      }
    } catch {
      setState({ item, status: "uncertain" });
    } finally { running.current = false; }
  }, [key, business, block, refresh]);

  useEffect(() => {
    function resume() {
      if (running.current || authService.getCacheScope() !== business) return;
      try {
        const item = readCorrection(key);
        if (item) void run(item, false);
        else {
          block(false);
          setState(current => current && "item" in current ? null : current);
        }
      } catch { setState({ status: "invalid" }); block(true); }
    }
    const timer = window.setTimeout(resume, 0);
    function changed(event: StorageEvent) {
      if (event.key !== key) return;
      resume();
      if (!event.newValue) refresh();
    }
    window.addEventListener("storage", changed);
    window.addEventListener("online", resume);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("storage", changed);
      window.removeEventListener("online", resume);
    };
  }, [business, key, run, block, refresh]);

  useEffect(() => {
    if (state && !payment) banner.current?.focus();
  }, [state, payment]);

  async function submit(input: ManualCorrectionAttempt) {
    // Canonicalize field order before persisting. A recovery reader must
    // compare identical bytes to avoid clearing another tab's submission.
    const item = correctionAttempt.parse(input);
    if (running.current || authService.getCacheScope() !== business || !navigator.onLine ||
        !retainSubmission(key, item, "new")) {
      throw Error(t("Periksa koneksi dan koreksi yang belum selesai, lalu coba lagi.",
        "Check your connection and any pending correction, then retry."));
    }
    close();
    await run(item, true);
  }

  return <>
    {payment && <ManualCorrectionDialog payment={payment} onClose={close} onSubmit={submit} />}
    {state && <section ref={banner} tabIndex={-1} aria-live="polite" aria-label={t("Hasil koreksi", "Correction result")}
      className="space-y-2 rounded-lg border bg-card p-4 text-sm wrap-anywhere scroll-mt-20">
      {state.status === "saved" ? <>
        <p className="font-semibold">{t("Koreksi pembayaran tersimpan.", "Payment correction saved.")}</p>
        <Link className="block font-medium text-primary underline" href={"/dashboard/invoices/" + state.invoiceId}>
          {state.invoiceNumber} · {state.receiptNumber}
        </Link>
        {state.receiptPublicId && <Button variant="outline" className="min-h-11" asChild>
          <Link href={"/r/" + state.receiptPublicId} prefetch={false}>{t("Buka kuitansi pengganti", "Open replacement receipt")}</Link>
        </Button>}
      </> : state.status === "deleted" ?
        <p>{t("Koreksi tercatat, tetapi pembayaran pengganti sudah dibatalkan.", "The replacement payment has since been cancelled.")}</p> :
        state.status === "invalid" ? <p role="alert">{t("Referensi koreksi di peramban ini rusak. Periksa riwayat pembayaran.",
          "This browser’s saved correction reference is invalid. Check payment history.")}</p> :
        state.status === "rejected" ? <p role="alert">{t("Koreksi ditolak. Periksa saldo dan status pembayaran sebelum meninjau ulang.",
          "Correction declined. Check the balances and payment status before reviewing again.")}</p> :
        "item" in state && <>
          <p className="font-medium">{t("Koreksi pembayaran", "Payment correction")} · {state.item.sourceInvoiceNumber}
            {state.item.sourceInvoiceId !== state.item.body.targetInvoiceId && " → " + state.item.targetInvoiceNumber}
            {" · "}{formatMoney(state.item.body.amount, state.item.currencyCode, state.item.currencyMinorUnit)}
          </p>
            {state.item.destination && <p className="wrap-anywhere">{receiptDate(state.item.destination.date, locale)}
              {" · "}{methods(state.item.destination.method)}
              {" · "}{state.item.destination.account || t("Belum ditentukan", "Unassigned")}</p>}
          {state.status === "checking" ? <p>{t("Memeriksa hasil…", "Checking status…")}</p> :
            state.status === "saving" ? <p>{t("Menyimpan…", "Saving…")}</p> :
            state.status === "missing" ? <>
              <p>{t("Koreksi belum ditemukan. Periksa kembali sebelum mengirim ulang.", "No correction found. Check the details before resending.")}</p>
              <div className="flex flex-wrap gap-2">
                <Button className="min-h-11" disabled={!isOnline} onClick={() => {
                  if (retainSubmission(key, state.item, "resume")) void run(state.item, true);
                  else void run(state.item, false);
                }}>{t("Kirim ulang koreksi", "Resend correction")}</Button>
                <Button variant="outline" className="min-h-11" onClick={() => {
                  clearSubmission(key, state.item); setState(null); block(false); refresh();
                }}>{t("Abaikan draf", "Discard draft")}</Button>
              </div>
            </> : <>
              <p>{t("Hasil belum pasti. Periksa status tanpa mencatat pembayaran lagi.", "Check the status without posting another payment.")}</p>
              <Button className="min-h-11" variant="outline" disabled={!isOnline} onClick={() => void run(state.item, false)}>
                {t("Periksa hasil koreksi", "Check correction status")}
              </Button>
            </>}
        </>}
      {!("item" in state) && state.status !== "invalid" &&
        <Button className="min-h-11" variant="ghost" onClick={() => setState(null)}>{t("Selesai", "Done")}</Button>}
    </section>}
  </>;
}
