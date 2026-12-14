"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";

export function ShareApproval({ id, version, onConflict }: { id: string; version: number; onConflict: () => void }) {
  const t = useTranslations("quotationApproval");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function share() {
    if (busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setMessage(""); setUrl("");
    try {
      // Another device may have revoked or replaced the previous address.
      const response = await authService.fetchWithAuth("/quotations/" + encodeURIComponent(id) + "/approval-link", {
        method: "POST", signal: controller.signal, body: JSON.stringify({ expectedVersion: version }),
      });
      if (controller.signal.aborted) return;
      if (response.status === 409) { onConflict(); return; }
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (controller.signal.aborted) return;
      const link = data.url ?? new URL("/q/" + encodeURIComponent(data.publicId), window.location.origin).href;
      setUrl(link);
      try { await navigator.clipboard.writeText(link); setMessage(t("copied")); }
      catch { setMessage(t("manualCopy")); }
    } catch { setMessage(t("shareFailed")); }
    finally { setBusy(false); }
  }
  return <div className="grid min-w-0 gap-2">
    <Button className="min-h-11" type="button" disabled={busy} onClick={share}>{t("copyLink")}</Button>
    {url && <Input aria-label={t("linkLabel")} readOnly value={url} onFocus={e => e.target.select()} />}
    {message && <p role="status" className="text-sm">{message}</p>}
  </div>;
}
