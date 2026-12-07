"use client";

import { use, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { CustomerDocument } from "@/components/customer-document";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney } from "@/lib/money";

type Decision = "accepted" | "rejected";
interface Offer {
  quotationNumber: string; businessName: string; customerName: string; validUntil: string;
  currencyCode: string; currencyMinorUnit: number; total: string; notes: string | null;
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
  const [offer, setOffer] = useState<Offer | null>(null);
  const [error, setError] = useState<"missing" | "failed" | "changed" | null>(null);
  const [selected, setSelected] = useState<Decision | null>(null);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const endpoint = API_BASE_URL + "/quotation-approvals/" + encodeURIComponent(publicId);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch(endpoint, { credentials: "omit", cache: "no-store", signal: controller.signal });
        if (!res.ok) {
          if (!controller.signal.aborted) setError(res.status === 404 ? "missing" : "failed");
          return;
        }
        const result = await res.json();
        if (!controller.signal.aborted) setOffer(result.data);
      } catch {
        if (!controller.signal.aborted) setError("failed");
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, revision]);

  async function confirm() {
    if (!selected || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(endpoint + "/decision", { method: "POST", credentials: "omit", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: selected }) });
      if (res.status === 409) {
        setSelected(null); setOffer(null); setError("changed"); setRevision(value => value + 1);
        return;
      }
      if (!res.ok) throw new Error();
      setOffer((await res.json()).data);
      setSelected(null);
    } catch {
      setError("failed");
    } finally { setSaving(false); }
  }

  if (!offer) return <CustomerDocument><h1 className="text-xl font-semibold">{t("title")}</h1>
    <p role="status">{error === "missing" || error === "failed" ? t(error) : common("loading")}</p>
    {error === "failed" && <Button onClick={() => { setError(null); setRevision(value => value + 1); }}>{common("tryAgain")}</Button>}
  </CustomerDocument>;
  const money = (value: string) => formatMoney(value, offer.currencyCode, offer.currencyMinorUnit);
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" });
  return <CustomerDocument>
    <header className="space-y-1">
      <p className="text-sm font-medium text-muted-foreground">{offer.businessName}</p>
      <h1 className="break-words text-2xl font-semibold">{t("title")} {offer.quotationNumber}</h1>
      <p>{t("forCustomer", { name: offer.customerName })}</p>
    </header>
    <div className="space-y-1 rounded-lg bg-muted p-4">
      <p className="text-sm text-muted-foreground">{t("total")}</p>
      <p className="text-3xl font-bold tabular-nums">{money(offer.total)}</p>
      <p className="text-sm">{t("validThrough", { date: date.format(new Date(offer.validUntil + "T12:00:00+07:00")) })}</p>
    </div>
    <ul className="divide-y">{offer.items.map((item, i) => <li className="flex justify-between gap-4 py-3" key={i}>
      <div className="min-w-0 break-words"><p>{item.description}</p><p className="text-sm text-muted-foreground">{item.qty} × {money(item.unitPrice)}</p></div>
      <strong className="text-right tabular-nums">{money(item.total)}</strong>
    </li>)}</ul>
    {offer.notes && <p className="whitespace-pre-wrap break-words">{offer.notes}</p>}
    {error && <p role="alert">{t(error)}</p>}
    {offer.state === "open" ? <section className="space-y-3 border-t pt-4">
      {selected ? <>
        <p>{t(selected === "accepted" ? "confirmAccept" : "confirmReject", { total: money(offer.total) })}</p>
        <div className="flex flex-wrap gap-2"><Button disabled={saving} onClick={confirm}>{t("confirm")}</Button>
          <Button variant="outline" disabled={saving} onClick={() => setSelected(null)}>{common("cancel")}</Button></div>
      </> : <div className="flex flex-wrap gap-2">
        <Button onClick={() => setSelected("accepted")}>{t("accept")}</Button>
        <Button variant="outline" onClick={() => setSelected("rejected")}>{t("reject")}</Button>
      </div>}
    </section> : <section aria-live="polite" className="space-y-1 rounded-md border p-4">
      <p className="font-medium">{t(offer.state)}</p>
      {offer.state === "archived" && offer.decision && <p>{t(offer.decision)}</p>}
      {offer.decidedAt && <p className="text-sm text-muted-foreground">{t("decidedOn", { date: new Intl.DateTimeFormat(locale, {
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Jakarta",
      }).format(new Date(offer.decidedAt)) })}</p>}
    </section>}
  </CustomerDocument>;
}
