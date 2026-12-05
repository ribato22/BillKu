"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Loader2, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney } from "@/lib/money";

type InvoiceMessage = { title: string; text: string; url: string };
const previewLifetimeMs = 60_000;

export function InvoiceShareButton({ publicId, path, autoFocus }: { publicId: string; path: string; autoFocus: boolean }) {
  const t = useTranslations("customerInvoice");
  const common = useTranslations("common");
  const locale = useLocale();
  const previewId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const currentRequest = useRef<AbortController | null>(null);
  const balanceCheckedAt = useRef(0);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<InvoiceMessage | null>(null);
  const [error, setError] = useState<"shareLoadFailed" | "shareFailed" | null>(null);

  useEffect(() => {
    function leavePage() {
      if (document.hidden) {
        currentRequest.current?.abort();
        setPreview(null);
      }
    }
    document.addEventListener("visibilitychange", leavePage);
    return () => {
      document.removeEventListener("visibilitychange", leavePage);
      currentRequest.current?.abort();
    };
  }, []);

  async function share() {
    if (currentRequest.current) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    setBusy(true);
    setError(null);
    const freshPreview = preview && Date.now() - balanceCheckedAt.current < previewLifetimeMs ? preview : null;
    let message = freshPreview;
    try {
      if (!message) {
        // A payment may have arrived since the owner opened this detail.
        const response = await fetch(API_BASE_URL + "/invoices/public/" + encodeURIComponent(publicId), {
          credentials: "omit", cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        const validRemaining = (typeof data.remaining === "number" && Number.isSafeInteger(data.remaining) && data.remaining >= 0) ||
          (typeof data.remaining === "string" && /^\d+$/.test(data.remaining));
        if (!data.invoiceNumber || !data.dueDate || !data.currencyCode || !validRemaining ||
          !Number.isInteger(data.currencyMinorUnit) || !["sent", "partial", "paid"].includes(data.status)) {
          throw new Error("Invalid invoice summary");
        }
        const dueDate = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(data.dueDate));
        const title = t("shareTitle", { number: data.invoiceNumber });
        const balance = data.status === "paid" && BigInt(data.remaining) > BigInt(0)
          ? t("review")
          : t("shareBalance", { amount: formatMoney(data.remaining, data.currencyCode, data.currencyMinorUnit) });
        message = {
          title,
          text: [title, balance, t("shareDueDate", { date: dueDate })].join("\n"),
          url: new URL(path, window.location.origin).href,
        };
        balanceCheckedAt.current = Date.now();
      }
      if (controller.signal.aborted) return;
      if (navigator.canShare && !navigator.canShare(message)) {
        setPreview(null);
        setError("shareFailed");
        return;
      }
      // Preserve a fresh gesture and let the owner review any changed balance.
      const previewChanged = preview && preview.text !== message.text;
      if (previewChanged || (!freshPreview && !navigator.userActivation?.isActive)) {
        setPreview(message);
        return;
      }
      await navigator.share(message);
      setPreview(null);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const name = cause instanceof Error ? cause.name : "";
      if (name === "AbortError") {
        setPreview(null);
      } else if (name === "NotAllowedError" && message && !freshPreview) {
        setPreview(message);
      } else {
        setPreview(null);
        setError(message ? "shareFailed" : "shareLoadFailed");
      }
    } finally {
      currentRequest.current = null;
      setBusy(false);
    }
  }

  return <div className="w-full min-w-0 sm:w-auto sm:max-w-sm">
    {preview && <section aria-label={t("sharePreview")} className="mb-2 space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
      <h2 className="font-semibold">{t("sharePreview")}</h2>
      <div id={previewId} className="space-y-1">
        <p className="whitespace-pre-line wrap-anywhere">{preview.text}</p>
        <p className="wrap-anywhere text-muted-foreground">{preview.url}</p>
      </div>
    </section>}
    <div className="flex items-center gap-2">
      <Button ref={trigger} type="button" size="lg" className="min-h-11 grow sm:grow-0" autoFocus={autoFocus}
        aria-busy={busy} aria-disabled={busy} aria-describedby={preview ? previewId : undefined} onClick={share}>
        {busy ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : <Share2 aria-hidden="true" />}
        {t(preview ? "chooseApp" : "share")}
      </Button>
      {preview && <Button type="button" variant="ghost" className="min-h-11" disabled={busy}
        onClick={() => { setPreview(null); trigger.current?.focus(); }}>{common("cancel")}</Button>}
    </div>
    {error && <p role="alert" className="mt-2 text-sm text-muted-foreground">{t(error)}</p>}
  </div>;
}
