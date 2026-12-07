"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";

export function ShareApproval({ id, version }: { id: string; version: number }) {
  const t = useTranslations("quotationApproval");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function share() {
    setBusy(true); setMessage("");
    try {
      let link = url;
      if (!link) {
        const response = await authService.fetchWithAuth("/quotations/" + encodeURIComponent(id) + "/approval-link", {
          method: "POST", body: JSON.stringify({ expectedVersion: version }),
        });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        link = data.url ?? new URL("/q/" + encodeURIComponent(data.publicId), window.location.origin).href;
        setUrl(link);
      }
      try { await navigator.clipboard.writeText(link); setMessage(t("copied")); }
      catch { setMessage(t("manualCopy")); }
    } catch { setMessage(t("shareFailed")); }
    finally { setBusy(false); }
  }
  return <div className="grid gap-2">
    <Button type="button" disabled={busy} onClick={share}>{t("copyLink")}</Button>
    {url && <Input aria-label={t("linkLabel")} readOnly value={url} onFocus={e => e.target.select()} />}
    {message && <p role="status" className="text-sm">{message}</p>}
  </div>;
}
