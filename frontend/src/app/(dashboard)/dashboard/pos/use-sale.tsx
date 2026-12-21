"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { checkSale, confirmed, readSale, saleAttempt, saleKey, type Attempt } from "./sale-attempt";
import { methodLabel, money, type Sale } from "./types";

type Pending = { item: Attempt; status: "checking" | "saving" | "uncertain" | "missing" };
type Action = "new" | "resume" | "check" | "discard";

export function useSale(scope: string, onSaved: (sale: Sale, ownCart: boolean) => void, refresh: () => void) {
  const key = saleKey(scope);
  const business = scope.split(":")[0];
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const cartRequest = useRef("");
  const locale = useLocale();

  const run = useCallback(async (item: Attempt, action: Action) => {
    if (busy.current || authService.getCacheScope() !== business) return;
    busy.current = true;
    const write = action === "new" || action === "resume";
    setPending({ item, status: write ? "saving" : "checking" });
    setError("");
    const work = async () => {
      if (authService.getCacheScope() !== business) return;
      if (write && !retainSubmission(key, item, action)) {
        const other = readSale(key);
        setPending(other && { item: other, status: "uncertain" });
        setError(locale === "id" ? "Periksa transaksi di tab lain dan pastikan penyimpanan peramban aktif."
          : "Check sales in other tabs and allow this browser to store the sale.");
        return;
      }
      let result;
      if (write) {
        const res = await authService.fetchWithAuth("/pos/sessions/" + item.sessionId + "/transactions", {
          method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(30000),
        });
        if ([400, 403, 404, 409, 422].includes(res.status)) {
          result = await checkSale(item);
          if (result.status === "missing") {
            const reason = (await res.json().catch(() => null))?.message;
            clearSubmission(key, item);
            setError(locale === "id" ? typeof reason === "string" ? reason : "Penjualan ditolak. Periksa stok dan sif."
              : "Sale declined. Check stock, shift and payment details.");
            setPending(null);
            refresh();
            return;
          }
        } else {
          if (!res.ok) throw Error("Unconfirmed");
          result = confirmed((await res.json()).data, item);
        }
      } else {
        result = await checkSale(item);
      }
      if (authService.getCacheScope() !== business) return;
      if (result.status === "saved") {
        clearSubmission(key, item);
        setPending(null);
        onSaved(result.sale, item.body.requestId === cartRequest.current);
      } else if (action === "discard" && readSubmission(key) === JSON.stringify(item)) {
        clearSubmission(key, item);
        setPending(null);
        refresh();
      } else {
        setPending({ item, status: "missing" });
      }
    };
    try {
      // Serialize checks, retries and dismissals across tabs for this register.
      if (navigator.locks) await navigator.locks.request(key, work);
      else await work();
    } catch {
      setPending({ item, status: "uncertain" });
    } finally { busy.current = false; }
  }, [business, key, locale, onSaved, refresh]);

  useEffect(() => {
    const resume = () => {
      if (busy.current || authService.getCacheScope() !== business) return;
      try {
        const item = readSale(key);
        if (item) void run(item, "check");
        else setPending(null);
      } catch {
        setError(locale === "id" ? "Referensi lokal rusak. Periksa riwayat sebelum mencatat penjualan lagi."
          : "Invalid saved reference. Review sale history before trying again.");
      }
    };
    const timer = window.setTimeout(resume, 0);
    function changed(event: StorageEvent) {
      if (event.key !== key || busy.current) return;
      // The other tab is submitting. Let it handle the response without
      // opening its receipt over this tab's cart or consuming its recovery key.
      if (event.newValue) {
        try {
          const item = readSale(key);
          if (item) setPending({ item, status: "uncertain" });
        } catch { resume(); }
      } else {
        setPending(null);
        refresh();
      }
    }
    window.addEventListener("storage", changed);
    window.addEventListener("online", resume);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("storage", changed);
      window.removeEventListener("online", resume);
    };
  }, [key, run, refresh, locale, business]);

  return {
    pending, error, run,
    submit: (input: Attempt) => {
      if (pending || busy.current) return;
      const parsed = saleAttempt.safeParse(input);
      if (parsed.success) {
        cartRequest.current = parsed.data.body.requestId;
        void run(parsed.data, "new");
      } else setError(locale === "id" ? "Periksa detail penjualan." : "Check sale details.");
    },
  };
}

export function PendingSale({ pending: { item, status }, online, run }: {
  pending: Pending; online: boolean; run: ReturnType<typeof useSale>["run"];
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return <section ref={ref} tabIndex={-1} aria-live="polite" className="bk-paper space-y-3 p-4 text-sm">
    <h2 className="font-semibold">{methodLabel(item.body.paymentMethod, t)} · {money(item, item.total)}</h2>
    {(status === "checking" || status === "saving") ?
      <p>{status === "checking" ? t("Memeriksa status…", "Checking status…") : t("Menyimpan transaksi…", "Saving sale…")}</p> :
      <>
        <p>{status === "missing" ? t("Penjualan belum ditemukan. Periksa rincian sebelum mengirim ulang.",
          "Sale not found. Review the order before retrying.") :
          t("Hasil penjualan belum diketahui. Periksa status sebelum menerima pembayaran lagi.",
            "Sale not confirmed. Check its status before taking another payment.")}</p>
        <ul>{item.body.items.map(line => <li className="wrap-anywhere" key={line.productId}>{line.qty} × {line.productName}</li>)}</ul>
        <div className="flex flex-wrap gap-2">
          <Button className="min-h-11" disabled={!online} onClick={() => run(item, "check")}>{t("Periksa status", "Check status")}</Button>
          {status === "missing" && <>
            <Button className="min-h-11" variant="outline" disabled={!online} onClick={() => run(item, "resume")}>
              {t("Simpan ulang", "Retry sale")}
            </Button>
            <Button className="min-h-11" variant="ghost" disabled={!online} onClick={() => run(item, "discard")}>
              {t("Batalkan percobaan", "Discard attempt")}
            </Button>
          </>}
        </div>
      </>}
  </section>;
}
