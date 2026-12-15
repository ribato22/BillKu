"use client";

import { useEffect, useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function PublicPdfButton({ endpoint, number, refresh, disabled }: {
  endpoint: string; number: string; refresh: () => void; disabled?: boolean;
}) {
  const t = useTranslations("invoiceDetail");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      // Revalidate the public link on every download. Never fall back to a cached file.
      const response = await fetch(endpoint + "/pdf", {
        credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
      });
      if (response.status === 404 || response.status === 409) {
        refresh();
        return;
      }
      if (!response.ok || !response.headers.get("content-type")?.startsWith("application/pdf")) {
        throw new Error("PDF unavailable");
      }
      const file = await response.blob();
      if (await file.slice(0, 5).text() !== "%PDF-" || controller.signal.aborted) throw new Error("Invalid PDF");
      const url = URL.createObjectURL(file);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = number.replace(/[^A-Za-z0-9._-]/g, "-") + ".pdf";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setFailed(true);
    } finally {
      clearTimeout(timer);
      request.current = null;
      setBusy(false);
    }
  }

  return <div className="flex flex-col items-center gap-2 print:hidden">
    <Button type="button" variant="outline" className="min-h-11" onClick={download} disabled={busy || disabled} aria-busy={busy}>
      {busy ? <Loader2 className="motion-safe:animate-spin" aria-hidden /> : <Download aria-hidden />}
      {t("downloadPdf")}
    </Button>
    {failed && <p role="alert" className="text-sm text-destructive">{t("pdfError")}</p>}
  </div>;
}
