"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
import { PricingBreakdown } from "@/components/document-pricing";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { CustomerDocument, DocumentHeader } from "@/components/customer-document";
import { PublicDocumentStatus, useVerifiedDocument } from "@/components/public-document-status";
import { PublicPdfButton } from "@/components/public-pdf-button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney } from "@/lib/money";

type Decision = "accepted" | "rejected";
interface Offer {
  quotationNumber: string; businessName: string; customerName: string; validUntil: string;
  currencyCode: string; currencyMinorUnit: number; total: string; notes: string | null;
  subtotal?: string; discountAmount?: string; taxAmount?: string; taxRateBps?: number;
  items: { description: string; qty: string; unitPrice: string; total: string }[];
  state: Decision | "open" | "expired" | "archived" | "converted";
  decision: Decision | null; decidedAt: string | null;
}

export default function PublicQuotation({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerOffer key={publicId} publicId={publicId} />;
}

function CustomerOffer({ publicId }: { publicId: string }) {
  const t = useTranslations("quotationApproval");
  const common = useTranslations("common");
  const locale = useLocale();
  const [error, setError] = useState<"failed" | "changed" | null>(null);
  const [selected, setSelected] = useState<Decision | null>(null);
  const [saving, setSaving] = useState(false);
  const opened = useRef(false);
  const endpoint = API_BASE_URL + "/quotation-approvals/" + encodeURIComponent(publicId);
  const reset = useCallback(() => {
    setSelected(null);
    setError(null);
    setSaving(false);
  }, []);
  const { data: offer, setData: setOffer, state, refresh, checking, verify, changed } = useVerifiedDocument<Offer>(endpoint, reset);
  const loaded = !!offer;
  const busy = checking || saving;

  useEffect(() => {
    if (!loaded || opened.current) return;
    // Count a visible document, not a preview fetch or a link opened in a background tab.
    function recordOpen() {
      if (document.visibilityState !== "visible" || opened.current) return;
      opened.current = true;
      document.removeEventListener("visibilitychange", recordOpen);
      void fetch(endpoint + "/opened", {
        method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      }).catch(() => {
        // Opening statistics are optional when the connection drops.
      });
    }
    document.addEventListener("visibilitychange", recordOpen);
    recordOpen();
    return () => document.removeEventListener("visibilitychange", recordOpen);
  }, [loaded, endpoint]);

  async function confirm() {
    if (!selected || busy || offer?.state !== "open") return;
    setError(null);
    const signal = await verify();
    if (!signal || signal.aborted || document.visibilityState !== "visible") return;
    setSaving(true);
    try {
      const res = await fetch(endpoint + "/decision", { method: "POST", credentials: "omit", cache: "no-store", signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: selected }) });
      if (signal.aborted) return;
      if (res.status === 404 || res.status === 409) {
        refresh();
        setError("changed");
        return;
      }
      if (!res.ok) throw new Error();
      const { data } = await res.json();
      if (signal.aborted) return;
      setOffer(data);
      setSelected(null);
    } catch {
      if (!signal.aborted) setError("failed");
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  if (!offer) return <PublicDocumentStatus state={state} retry={refresh} missing={t("missing")} />;
  const money = (value: string) => formatMoney(value, offer.currencyCode, offer.currencyMinorUnit);
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" });
  return <CustomerDocument actions={offer.state !== "expired" &&
    <PublicPdfButton endpoint={endpoint} number={offer.quotationNumber} refresh={refresh} disabled={busy} />}>
    <DocumentHeader business={offer.businessName}
      status={<p className="text-sm text-muted-foreground">{t("forCustomer", { name: offer.customerName })}</p>}>
      <h1><span className="bk-title">{t("title")}</span>{" "}
        <span className="bk-code mt-1 block text-sm text-muted-foreground">{offer.quotationNumber}</span>
      </h1>
    </DocumentHeader>
    <div className={`space-y-1 rounded-md p-4 sm:px-6 sm:py-5 print:break-inside-avoid print:border print:bg-white print:text-black ${offer.state === "open" || offer.state === "accepted" ? "bk-weave bg-secondary text-secondary-foreground" : "bg-muted"}`}>
      <p className="text-sm font-medium">{t("total")}</p>
      <p className="bk-amount text-3xl font-bold tracking-tight sm:text-4xl">{money(offer.total)}</p>
      <p className="text-sm">{t("validThrough", { date: date.format(new Date(offer.validUntil + "T12:00:00+07:00")) })}</p>
    </div>
    <ul className="divide-y border-y">{offer.items.map((item, i) => <li className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3" key={i}>
      <div className="min-w-0 grow basis-32"><p>{item.description}</p><p className="text-sm text-muted-foreground">{item.qty} × {money(item.unitPrice)}</p></div>
      <strong className="bk-amount ms-auto text-right">{money(item.total)}</strong>
    </li>)}</ul>
    <PricingBreakdown document={offer} digits={offer.currencyMinorUnit} />
    {offer.notes && <p className="whitespace-pre-wrap break-words">{offer.notes}</p>}
    {error && <p role="alert" className="text-destructive print:hidden">{t(error)}</p>}
    {!error && changed && !selected && offer.state === "open" &&
      <p role="status" className="text-sm font-medium print:hidden">{t("changed")}</p>}
    {offer.state === "open" ? <section className="space-y-3 print:hidden [&_button]:min-h-11">
      {selected ? <>
        <p>{t(selected === "accepted" ? "confirmAccept" : "confirmReject", { total: money(offer.total) })}</p>
        <div className="flex flex-wrap gap-2"><Button disabled={busy} aria-busy={busy} onClick={confirm}>{t("confirm")}</Button>
          <Button variant="outline" disabled={busy} onClick={() => setSelected(null)}>{common("cancel")}</Button></div>
      </> : <div className="flex flex-wrap gap-2">
        <Button onClick={() => setSelected("accepted")}>{t("accept")}</Button>
        <Button variant="outline" onClick={() => setSelected("rejected")}>{t("reject")}</Button>
      </div>}
    </section> : <section aria-live="polite" className="bk-perforation space-y-1 pt-4 print:break-inside-avoid">
      <p className="font-medium">{t(offer.state)}</p>
      {offer.state === "archived" && offer.decision && <p>{t(offer.decision)}</p>}
      {offer.decidedAt && <p className="text-sm text-muted-foreground">{t("decidedOn", { date: new Intl.DateTimeFormat(locale, {
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Jakarta",
      }).format(new Date(offer.decidedAt)) })}</p>}
    </section>}
  </CustomerDocument>;
}
