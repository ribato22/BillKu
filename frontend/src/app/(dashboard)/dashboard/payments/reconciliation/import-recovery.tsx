"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { forgetImport, runImport, type Imported, type UploadBody, type useImportAttempt } from "./import-attempt";

export function ImportRecovery({ pending, file, disabled, onDone }: {
  pending: NonNullable<ReturnType<typeof useImportAttempt>>; file?: UploadBody; disabled?: boolean;
  onDone: (saved: boolean, result?: Imported) => void;
}) {
  const { key, item, raw } = pending;
  const { isOnline } = useSync();
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [state, setState] = useState<"unknown" | "failed" | "missing" | "changed" | "deleted">("unknown");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);

  async function run(action: "check" | "retry" | "discard") {
    if (running.current || disabled || (item && (!isOnline || !navigator.onLine))) return;
    running.current = true;
    setBusy(true);
    try {
      if (!item) {
        if (action === "discard") { forgetImport(key, raw); onDone(false); }
        return;
      }
      const result = await runImport(key, item, action, file);
      if (result.status === "saved") onDone(true, result.result);
      else if (result.status === "discarded") onDone(false);
      else setState(result.status);
    } catch {
      setState("failed");
    } finally { running.current = false; setBusy(false); }
  }

  const upload = item?.kind === "import";
  const resend = !upload || file?.requestId === item.body.requestId;
  const unavailable = disabled || busy || !isOnline;
  const message = {
    unknown: t("Hasil perubahan belum diketahui. Periksa status tanpa mengirim ulang.", "Confirmation was not received. Check the status without resending."),
    failed: t("Status impor belum dapat diperiksa. Coba lagi saat terhubung.", "Could not check the import. Try again when connected."),
    missing: resend ? t("Permintaan belum ditemukan. Periksa rincian sebelum mengirim ulang.", "Request not found. Review the details before resending.")
      : t("Impor belum ditemukan. Tutup pemeriksaan, lalu pilih dan tinjau ulang berkas CSV.", "Import not found. Dismiss this check, then select and review the CSV again."),
    changed: t("Impor sudah berubah. Periksa riwayat sebelum melanjutkan.", "The import changed. Check the import history before continuing."),
    deleted: t("Impor ini sudah tidak tersedia.", "This import is no longer available."),
  }[state];
  return <div className="space-y-3 rounded-lg border border-amber-500 p-3 text-sm wrap-anywhere scroll-mt-20"
    ref={panel} tabIndex={-1} aria-busy={busy}>
    {!item ? <>
      <p role="alert">{t("Referensi impor rusak. Periksa riwayat mutasi sebelum menghapus referensi lokal.",
        "This import reference is damaged. Check statement history before deleting it locally.")}</p>
      <Button variant="outline" disabled={busy} onClick={() => run("discard")}>{t("Hapus referensi rusak", "Delete damaged reference")}</Button>
    </> : <>
      <p className="font-medium">{upload ? t("Impor mutasi bank", "Bank statement import") :
        item.source + " → " + (item.target ?? t("Pembatalan", "Cancellation"))} · {item.count} {t("mutasi", "entries")}</p>
      {!upload && <p>{item.body.reason}</p>}
      <p role="alert">{message}</p>
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" disabled={unavailable} onClick={() => run("check")}>
          {upload ? t("Periksa hasil impor", "Check import result") : t("Periksa perubahan impor", "Check import changes")}
        </Button>
        {state === "missing" && resend && <Button className="min-h-11" variant={item.kind === "cancel" ? "destructive" : "outline"}
          disabled={unavailable} onClick={() => run("retry")}>{t("Kirim ulang", "Resend")}</Button>}
        {["missing", "changed", "deleted"].includes(state) && <Button className="min-h-11" variant="ghost"
          disabled={unavailable} onClick={() => run("discard")}>{t("Tutup pemeriksaan", "Dismiss review")}</Button>}
      </div>
    </>}
  </div>;
}
