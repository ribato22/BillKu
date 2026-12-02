"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Check, Copy, ExternalLink, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InvoiceShareButton } from "@/components/invoice-share-button";
import { receiptDate, receiptPath, type PublicReceipt } from "@/lib/receipts";
import { formatMoney } from "@/lib/money";

const subscribe = () => () => {};
function supportsSharing() {
  return window.isSecureContext && typeof navigator.share === "function" &&
    (!navigator.canShare || navigator.canShare({ title: "BillKu", text: "BillKu", url: window.location.origin }));
}

function ReceiptShareButton({ receipt }: { receipt: PublicReceipt }) {
  const t = useTranslations("paymentReceipt");
  const locale = useLocale();
  const sharing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function shareReceipt() {
    if (sharing.current) return;
    sharing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const money = (value: number) => formatMoney(value, receipt.currencyCode, receipt.currencyMinorUnit);
      const title = t("shareTitle", { number: receipt.receiptNumber });
      const lines = [
        title,
        t("shareInvoice", { number: receipt.invoiceNumber, date: receiptDate(receipt.date, locale) }),
        t("shareReceived", { amount: money(receipt.amount) }),
      ];
      if (receipt.remainingAfter !== null) {
        lines.push(t("shareRemainingAfter", { amount: money(receipt.remainingAfter) }));
      }
      const data = { title, text: lines.join("\n"), url: new URL(receiptPath(receipt.publicId), window.location.origin).href };
      if (navigator.canShare && !navigator.canShare(data)) {
        setFailed(true);
        return;
      }
      await navigator.share(data);
    } catch (cause) {
      if (!(cause instanceof Error && cause.name === "AbortError")) setFailed(true);
    } finally {
      sharing.current = false;
      setBusy(false);
    }
  }

  return <div className="w-full min-w-0 sm:w-auto sm:max-w-sm">
    <Button type="button" size="lg" className="min-h-11 w-full sm:w-auto"
      aria-busy={busy} aria-disabled={busy} onClick={shareReceipt}>
      <Share2 aria-hidden="true" />{t("share")}
    </Button>
    {failed && <p role="alert" className="mt-2 text-sm text-muted-foreground">{t("shareFailed")}</p>}
  </div>;
}

type DocumentLinksProps = (
  { kind: "invoice" | "receipt"; publicId: string } |
  { kind: "receiptConfirmation"; receipt: PublicReceipt }
) & { focusPrimary?: boolean };

export function CustomerDocumentLinks(props: DocumentLinksProps) {
  const { kind, focusPrimary = false } = props;
  const invoice = useTranslations("customerInvoice");
  const receipt = useTranslations("paymentReceipt");
  const compact = kind === "receipt";
  const nativeShare = useSyncExternalStore(subscribe, supportsSharing, () => false) && !compact;
  const publicId = props.kind === "receiptConfirmation" ? props.receipt.publicId : props.publicId;
  const path = kind === "invoice" ? "/i/" + encodeURIComponent(publicId) : receiptPath(publicId);
  const open = kind === "invoice" ? invoice("open") : receipt("open");
  const copy = kind === "invoice" ? invoice("copy") : receipt("copy");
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
    {nativeShare && (props.kind === "receiptConfirmation"
      ? <ReceiptShareButton receipt={props.receipt} />
      : <InvoiceShareButton publicId={publicId} path={path} autoFocus={focusPrimary} />)}
    {compact ? <>{openLink}{copyButton}</> : <>{copyButton}{openLink}</>}
    <span role="status" className="sr-only">{copied ? invoice("copied") : ""}</span>
    {manualCopy && <div className="w-full min-w-0 space-y-1">
      <p role="status" className="text-sm text-muted-foreground">{invoice("copyManually")}</p>
      <input ref={manualInput} aria-label={copy} className="w-full min-w-0 rounded-md border bg-background px-3 py-2 text-base"
        readOnly value={manualCopy} onFocus={event => event.target.select()} autoFocus />
    </div>}
  </div>;
}
