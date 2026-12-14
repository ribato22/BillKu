"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Check, Copy, ExternalLink, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InvoiceShareButton } from "@/components/invoice-share-button";
import { receiptDate, receiptPath, type PublicReceipt } from "@/lib/receipts";
import { formatMoney, type MinorAmount } from "@/lib/money";

const subscribe = () => () => {};
function supportsSharing() {
  return window.isSecureContext && typeof navigator.share === "function" &&
    (!navigator.canShare || navigator.canShare({ title: "BillKu", text: "BillKu", url: window.location.origin }));
}

type ShareableReceipt = Pick<PublicReceipt, "publicId" | "invoiceNumber" | "date"> & { cancelled?: boolean };

function ReceiptShareButton({ receipt, confirmation }: { receipt: ShareableReceipt; confirmation?: PublicReceipt }) {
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
      const title = confirmation ? t("shareTitle", { number: confirmation.receiptNumber }) : t(receipt.cancelled ? "cancelledTitle" : "column");
      const lines = [title, t("shareInvoice", { number: receipt.invoiceNumber, date: receiptDate(receipt.date, locale) })];
      if (confirmation) {
        const money = (value: MinorAmount) => formatMoney(value, confirmation.currencyCode, confirmation.currencyMinorUnit);
        lines.push(t("shareReceived", { amount: money(confirmation.amount) }));
        if (confirmation.remainingAfter !== null) lines.push(t("shareRemainingAfter", { amount: money(confirmation.remainingAfter) }));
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

  return <div className={confirmation ? "w-full min-w-0 sm:w-auto sm:max-w-sm" : "min-w-0"}>
    <Button type="button" size={confirmation ? "lg" : "sm"} className="min-h-11 w-full sm:w-auto"
      aria-busy={busy} aria-disabled={busy} onClick={shareReceipt}>
      <Share2 aria-hidden="true" />{t("share")}
    </Button>
    {failed && <p role="alert" className="mt-2 text-sm text-muted-foreground">{t("shareFailed")}</p>}
  </div>;
}

type DocumentLinksProps = (
  { kind: "invoice" | "receipt"; publicId: string } |
  { kind: "return"; publicId: string; returnNumber: string } |
  { kind: "receiptHistory"; receipt: ShareableReceipt } |
  { kind: "receiptConfirmation"; receipt: PublicReceipt }
) & { focusPrimary?: boolean };

export function CustomerDocumentLinks(props: DocumentLinksProps) {
  const { kind, focusPrimary = false } = props;
  const invoice = useTranslations("customerInvoice");
  const receipt = useTranslations("paymentReceipt");
  const returns = useTranslations("invoiceReturns");
  const compact = kind === "receipt";
  const nativeShare = useSyncExternalStore(subscribe, supportsSharing, () => false) && !compact;
  const history = kind === "receiptHistory";
  const publicId = "receipt" in props ? props.receipt.publicId : props.publicId;
  const path = kind === "invoice" ? "/i/" + encodeURIComponent(publicId)
    : kind === "return" ? "/retur/" + encodeURIComponent(publicId) : receiptPath(publicId);
  const labels = kind === "invoice" ? invoice : kind === "return" ? returns : receipt;
  const open = labels("open");
  const copy = labels("copy");
  const [manualCopy, setManualCopy] = useState("");
  const [copied, setCopied] = useState(false);
  const manualInput = useRef<HTMLInputElement>(null);
  const [shareFailed, setShareFailed] = useState(false);
  const [sharing, setSharing] = useState(false);

  async function shareReturn() {
    if (props.kind !== "return" || sharing) return;
    setSharing(true);
    setShareFailed(false);
    try {
      await navigator.share({
        title: returns("shareTitle", { number: props.returnNumber }),
        url: new URL(path, window.location.origin).href,
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) setShareFailed(true);
    } finally { setSharing(false); }
  }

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
    <Button variant={compact || nativeShare ? "outline" : "default"} type="button" size={compact || (history && nativeShare) ? "icon-sm" : history ? "sm" : "lg"}
      className={compact ? undefined : history ? "min-h-11" : "min-h-11 w-full sm:w-auto"} onClick={copyLink}
      autoFocus={focusPrimary && !nativeShare} aria-label={copy} title={copy}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {!compact && !(history && nativeShare) && (copied ? invoice("copied") : copy)}
    </Button>
  );

  return <div className={compact || history ? "flex min-w-0 flex-wrap items-center gap-2" : "flex min-w-0 flex-col items-center gap-1 sm:flex-row sm:flex-wrap sm:gap-2"}>
    {nativeShare && (kind === "return"
      ? <Button type="button" className="min-h-11 w-full sm:w-auto" disabled={sharing} onClick={shareReturn}>
          <Share2 aria-hidden="true" />{returns("share")}
        </Button>
      : "receipt" in props
      ? <ReceiptShareButton receipt={props.receipt} confirmation={props.kind === "receiptConfirmation" ? props.receipt : undefined} />
      : <InvoiceShareButton publicId={publicId} path={path} autoFocus={focusPrimary} />)}
    {compact ? <>{openLink}{copyButton}</> : <>{copyButton}{openLink}</>}
    {shareFailed && <p role="alert" className="text-sm text-muted-foreground">{returns("shareFailed")}</p>}
    <span role="status" className="sr-only">{copied ? invoice("copied") : ""}</span>
    {manualCopy && <div className="w-full min-w-0 space-y-1">
      <p role="status" className="text-sm text-muted-foreground">{invoice("copyManually")}</p>
      <input ref={manualInput} aria-label={copy} className="w-full min-w-0 rounded-md border bg-background px-3 py-2 text-base"
        readOnly value={manualCopy} onFocus={event => event.target.select()} autoFocus />
    </div>}
  </div>;
}
