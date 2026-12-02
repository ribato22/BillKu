"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { receiptPath } from "@/lib/receipts";

export function CustomerDocumentLinks({ publicId, kind }: { publicId: string; kind: "invoice" | "receipt" }) {
  const invoice = useTranslations("customerInvoice");
  const receipt = useTranslations("paymentReceipt");
  const compact = kind === "receipt";
  const path = compact ? receiptPath(publicId) : "/i/" + encodeURIComponent(publicId);
  const open = compact ? receipt("open") : invoice("open");
  const copy = compact ? receipt("copy") : invoice("copy");
  const [manualCopy, setManualCopy] = useState("");
  const [copied, setCopied] = useState(false);

  async function copyLink() {
    const url = new URL(path, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setManualCopy("");
    } catch {
      setManualCopy(url);
    }
  }

  return <div className="flex flex-wrap items-center gap-2">
    <Button variant={compact ? "link" : "outline"} size={compact ? "sm" : "default"} asChild>
      <Link target="_blank" rel="noopener noreferrer" prefetch={false} href={path}>{open}</Link>
    </Button>
    <Button variant="outline" type="button" size={compact ? "icon-sm" : "default"} onClick={copyLink}
      aria-label={copy} title={copy}>
      {compact ? (copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />)
        : copied ? invoice("copied") : copy}
    </Button>
    {compact && copied && <span role="status" className="sr-only">{invoice("copied")}</span>}
    {manualCopy && <input aria-label={copy} className="w-full min-w-32 rounded border px-2 py-1"
      readOnly value={manualCopy} onFocus={event => event.target.select()} autoFocus />}
  </div>;
}
