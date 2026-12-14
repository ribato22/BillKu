"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link2Off, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { ShareApproval } from "./share-approval";

export interface ApprovalLinkSummary {
  contentVersion: number;
  generation: number;
  revokedAt: string | null;
  accessExpiresAt: string | null;
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  decision: "accepted" | "rejected" | null;
  decidedAt: string | null;
  decisionSource: string | null;
}

interface ApprovalLink extends ApprovalLinkSummary {
  createdAt: string;
  archived: boolean;
  state: "open" | "accepted" | "rejected" | "archived" | "converted" | "expired" | "revoked";
}

interface Props {
  quotation: { id: string; quotationNumber: string; customer: { name: string }; contentVersion: number };
  onClose: () => void;
}

export function ManageApprovalLinks({ quotation, onClose }: Props) {
  const t = useTranslations("quotationApproval");
  const common = useTranslations("common");
  const locale = useLocale();
  const [links, setLinks] = useState<ApprovalLink[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState<{ action: "revoke" | "regenerate"; link: ApprovalLink } | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = "/quotations/" + encodeURIComponent(quotation.id) + "/approval-links";
  const formatter = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta", hour12: false,
  });
  const time = (date: string) => formatter.format(new Date(date)) + " WIB";

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await authService.fetchWithAuth(endpoint, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!controller.signal.aborted) setLinks(data);
      } catch {
        if (!controller.signal.aborted) setLinks([]);
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, revision]);

  function refresh() {
    setPending(null);
    setLinks(null);
    setRevision(value => value + 1);
  }

  function conflict() {
    toast.error(t("linkChanged"));
    refresh();
  }

  async function confirm() {
    if (busy || !pending) return;
    const { action, link } = pending;
    setBusy(true);
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + action, {
        method: "POST", body: JSON.stringify({ expectedVersion: link.contentVersion, expectedGeneration: link.generation }),
      });
      if (response.status === 409) { toast.error(t("linkChanged")); return; }
      if (!response.ok) throw new Error();
      toast.success(t(action === "revoke" ? "revokedSuccess" : "regenerated"));
    } catch {
      toast.error(t("changeFailed"));
    } finally {
      setBusy(false);
      // A lost response may still have invalidated the address on the server.
      refresh();
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent showCloseButton={!busy} className="max-h-[90dvh] overflow-y-auto p-4 sm:max-w-lg sm:p-6">
      <DialogHeader className="min-w-0 pr-8 text-left">
        <DialogTitle>{t("manage")}</DialogTitle>
        <DialogDescription className="break-words">{quotation.quotationNumber} · {quotation.customer.name}</DialogDescription>
      </DialogHeader>
      {!links ? <p role="status">{common("loading")}</p> : links.length === 0 ? (
        <div className="space-y-3">
          <p role="alert">{t("loadFailed")}</p>
          <Button onClick={refresh} variant="outline">{common("tryAgain")}</Button>
        </div>
      ) : <>
        <ul className="grid min-w-0 gap-3">
          {links.map(link => {
            const current = link.contentVersion === quotation.contentVersion && !link.archived;
            const status = link.state === "open" ? (link.firstOpenedAt ? "viewed" : "unopened") : link.state;
            const version = t("version", { number: link.contentVersion + 1 });
            return <li key={link.contentVersion} aria-label={version} className="min-w-0 space-y-3 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium">{version}</h3>
                <Badge variant={status === "accepted" || status === "viewed" ? "default" : "secondary"}>
                  {t("linkStatus." + status)}
                </Badge>
              </div>
              <dl className="grid gap-1.5 text-xs">
                {([
                  ["created", link.createdAt], ["firstOpen", link.firstOpenedAt], ["lastOpen", link.lastOpenedAt],
                  [link.decision === "accepted" ? "approvedOn" : "declinedOn", link.decidedAt], ["revokedOn", link.revokedAt],
                ] as const).map(([label, date]) => date && <div key={label} className="flex flex-wrap justify-between gap-x-3 gap-y-1">
                  <dt className="text-muted-foreground">{t(label)}</dt>
                  <dd className="tabular-nums"><time dateTime={date}>{time(date)}</time></dd>
                </div>)}
              </dl>
              {pending?.link === link ? <div className="space-y-3 rounded-md bg-muted p-3">
                <p role="alert" className="text-sm">{t(pending.action === "revoke" ? "revokePrompt" : "regeneratePrompt")}</p>
                <div className="flex flex-wrap gap-2">
                  <Button className="min-h-11" disabled={busy} variant="outline" onClick={() => setPending(null)}>{common("cancel")}</Button>
                  <Button className="min-h-11" disabled={busy} variant={pending.action === "revoke" ? "destructive" : "default"}
                    onClick={confirm}>{t(pending.action === "revoke" ? "confirmRevoke" : "confirmRegenerate")}</Button>
                </div>
              </div> : !pending && <>
                {current && !link.revokedAt && link.state !== "expired" && <ShareApproval id={quotation.id} version={link.contentVersion} onConflict={conflict} />}
                <div className="flex flex-wrap justify-between gap-2">
                  {current && <Button className="min-h-11" variant="outline" onClick={() => setPending({ action: "regenerate", link })}>
                    <RefreshCw aria-hidden="true" />{t("regenerate")}
                  </Button>}
                  {!link.revokedAt && <Button className="min-h-11 text-destructive" variant="ghost" onClick={() => setPending({ action: "revoke", link })}>
                    <Link2Off aria-hidden="true" />{t("revoke")}
                  </Button>}
                </div>
              </>}
            </li>;
          })}
        </ul>
        {!pending && <Button className="min-h-11" variant="ghost" onClick={refresh}>
          <RefreshCw aria-hidden="true" />{t("refreshLinks")}
        </Button>}
      </>}
    </DialogContent>
  </Dialog>;
}
