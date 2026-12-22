"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { readSubmission } from "@/lib/submission-recovery";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { reviewKind } from "./bank-action";
import { readSettlement, recoverSettlement, settlementEvent, type SettlementAction } from "./pos-attempt";
import { BankDate, money } from "./reconciliation";

function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(settlementEvent, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(settlementEvent, update);
  };
}

export function usePendingSettlement(key: string | null) {
  const raw = useSyncExternalStore(subscribe, () => key && readSubmission(key), () => null);
  return useMemo(() => key && raw !== null ? { key, raw, item: readSettlement(raw) } : null, [key, raw]);
}

export function PosRecovery({ pending, onDone }: {
  pending: NonNullable<ReturnType<typeof usePendingSettlement>>;
  onDone: (message: string) => void;
}) {
  const { key, raw, item } = pending;
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const { isOnline, sync } = useSync();
  const review = useTranslations("transactionReview");
  const panel = useRef<HTMLElement>(null);
  const [status, setStatus] = useState<"unknown" | "missing" | "changed" | "deleted" | "failed">("unknown");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  useEffect(() => { panel.current?.focus(); }, []);

  const dismissed = t("Pemeriksaan ditutup. Periksa riwayat mutasi sebelum melanjutkan.",
    "Review closed. Check the statement history before continuing.");
  if (!item) {
    function discardInvalid() {
      for (const store of ["localStorage", "sessionStorage"] as const) {
        try {
          if (window[store].getItem(key) === raw) window[store].removeItem(key);
        } catch { /* Do not overwrite a reference we cannot read. */ }
      }
      window.dispatchEvent(new Event(settlementEvent));
      if (readSubmission(key) === null) onDone(dismissed);
    }
    return <section ref={panel} tabIndex={-1} className="bk-paper space-y-3 p-4 text-sm">
      <p role="alert">{t("Referensi pencairan di peramban ini rusak. Periksa riwayat mutasi sebelum menghapus referensi lokal.",
        "The saved settlement reference is damaged. Check statement history before deleting this local reference.")}</p>
      <Button variant="outline" onClick={discardInvalid}>{t("Hapus referensi rusak", "Delete damaged reference")}</Button>
    </section>;
  }
  const unlink = "reason" in item.body;
  const bank = "action" in item;
  async function run(action: Exclude<SettlementAction, "new">) {
    if (!item || running.current || !navigator.onLine) return;
    running.current = true;
    setBusy(true);
    try {
      const result = await recoverSettlement(key, item, action);
      if (result === "saved") {
        if ("action" in item) {
          if (item.action === "expense") void sync();
          if (["confirm", "allocations", "correction"].includes(item.action)) void refreshReminderLedger().catch(() => {});
          onDone(t("Perubahan mutasi tersimpan.", "Statement change saved."));
        } else onDone(unlink
          ? t("Tautan pencairan kasir dilepas.", "POS settlement unlinked.")
          : t("Pencairan kasir ditautkan.", "POS settlement linked."));
      } else if (result === "discarded") onDone(dismissed);
      else if (result === "missing" || result === "deleted" || result === "changed") setStatus(result);
      else setStatus("failed");
    } catch {
      setStatus("failed");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const message = {
    unknown: t("Konfirmasi belum diterima. Periksa status sebelum melanjutkan.", "Confirmation was not received. Check the status before continuing."),
    failed: bank ? t("Status mutasi belum dapat diperiksa. Coba lagi saat terhubung.", "Could not check this bank entry. Try again when connected.") :
      t("Status pencairan belum dapat diperiksa. Coba lagi saat terhubung.", "Could not check the settlement status. Try again when connected."),
    changed: bank ? t("Mutasi atau transaksi terkait sudah berubah. Periksa riwayat mutasi. Permintaan lama tidak akan dikirim ulang.",
      "The statement or related transaction changed. Check the statement history. The previous request will not be resent.") :
      t("Mutasi atau pencairan sudah berubah. Periksa riwayat mutasi. Permintaan lama tidak akan dikirim ulang.",
      "The statement or settlement changed. Check the statement history. The previous request will not be resent."),
    deleted: t("Mutasi tidak lagi tersedia. Permintaan lama tidak akan dikirim ulang.",
      "This statement entry is no longer available. The previous request will not be resent."),
    missing: t("Permintaan belum ditemukan. Periksa rincian sebelum mengirim ulang permintaan yang sama.",
      "Request not found. Check the details before resending the same request."),
  }[status];
  return <section ref={panel} tabIndex={-1} aria-live="polite" aria-busy={busy}
    className="bk-paper scroll-mt-20 space-y-3 border-amber-500 p-4 text-sm wrap-anywhere">
    <h2 className="font-semibold">{bank ? review(reviewKind(item)) :
      unlink ? t("Pelepasan pencairan kasir", "Unlink POS settlement") : t("Pencairan kasir", "POS settlement")}</h2>
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      <BankDate date={item.date} />
      <span className="bk-amount font-semibold">{money(item.amount, item, locale)}</span>
      {"allocations" in item.body && item.body.allocations.length > 0 &&
        <span>{item.body.allocations.length} {t("faktur", "invoices")}</span>}
      {"paymentIds" in item.body && item.body.paymentIds.length > 0 &&
        <span>{item.body.paymentIds.length} {t("kuitansi", "receipts")}</span>}
      {"transactionIds" in item.body && <>
        <span>{item.body.transactionIds.length} {t("struk", "receipts")}</span>
        {!!item.body.refundIds && <span>{item.body.refundIds.length} {t("refund", "refunds")}</span>}
        <span>{t("Biaya", "Fee")} {money(item.body.fee, item, locale)}</span>
      </>}
    </div>
    <p>{message}</p>
    <div className="flex flex-wrap gap-2">
      <Button className="min-h-11" disabled={busy || !isOnline} onClick={() => run("check")}>
        {bank ? t("Periksa hasil", "Check result") : t("Periksa pencairan", "Check settlement")}
      </Button>
      {status === "missing" && <Button className="min-h-11" variant="outline" disabled={busy || !isOnline} onClick={() => run("retry")}>
        {t("Kirim ulang", "Resend")}
      </Button>}
      {(status === "missing" || status === "changed" || status === "deleted") &&
        <Button className="min-h-11" variant="ghost" disabled={busy || !isOnline} onClick={() => run("discard")}>
          {t("Tutup pemeriksaan", "Dismiss review")}
        </Button>}
    </div>
  </section>;
}
