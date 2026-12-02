"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Check, Copy, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InvoiceShareButton } from "@/components/invoice-share-button";
import { receiptPath } from "@/lib/receipts";

const subscribe = () => () => {};
function supportsSharing() {
  return window.isSecureContext && typeof navigator.share === "function" &&
    (!navigator.canShare || navigator.canShare({ title: "BillKu", text: "BillKu", url: window.location.origin }));
}

export function CustomerDocumentLinks({ publicId, kind, focusPrimary = false }: { publicId: string; kind: "invoice" | "receipt"; focusPrimary?: boolean }) {
  const invoice = useTranslations("customerInvoice");
  const receipt = useTranslations("paymentReceipt");
  const compact = kind === "receipt";
  const nativeShare = useSyncExternalStore(subscribe, supportsSharing, () => false) && !compact;
  const path = compact ? receiptPath(publicId) : "/i/" + encodeURIComponent(publicId);
  const open = compact ? receipt("open") : invoice("open");
  const copy = compact ? receipt("copy") : invoice("copy");
  const [manualCopy, setManualCopy] = useState("");
  const [copied, setCopied] = useState(false);
  const manualInput = useRef<HTMLInputElement>(null);

  async function copyLink() {
    const url = new URL(path, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setManualCopy("");
    } catch {
      setCopied(false);
      setManualCopy(url);
      manualInput.current?.focus();
      manualInput.current?.select();
    }
  }

  const openLink = (
    <Button variant={compact ? "link" : "ghost"} size={compact ? "sm" : "default"} className={compact ? undefined : "min-h-11"} asChild>
      <Link target="_blank" rel="noopener noreferrer" prefetch={false} href={path}>
        {open}
        {!compact && <ExternalLink aria-hidden="true" />}
      </Link>
    </Button>
  );
  const copyButton = (
    <Button variant={compact || nativeShare ? "outline" : "default"} type="button" size={compact ? "icon-sm" : "lg"}
      className={compact ? undefined : "min-h-11 w-full sm:w-auto"} onClick={copyLink}
      autoFocus={focusPrimary && !nativeShare} aria-label={copy} title={copy}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {!compact && (copied ? invoice("copied") : copy)}
    </Button>
  );

  return <div className={compact ? "flex flex-wrap items-center gap-2" : "flex min-w-0 flex-col items-center gap-1 sm:flex-row sm:flex-wrap sm:gap-2"}>
    {nativeShare && <InvoiceShareButton publicId={publicId} path={path} autoFocus={focusPrimary} />}
    {compact ? <>{openLink}{copyButton}</> : <>{copyButton}{openLink}</>}
    <span role="status" className="sr-only">{copied ? invoice("copied") : ""}</span>
    {manualCopy && <div className="w-full min-w-0 space-y-1">
      <p role="status" className="text-sm text-muted-foreground">{invoice("copyManually")}</p>
      <input ref={manualInput} aria-label={copy} className="w-full min-w-0 rounded-md border bg-background px-3 py-2 text-base"
        readOnly value={manualCopy} onFocus={event => event.target.select()} autoFocus />
    </div>}
  </div>;
}
