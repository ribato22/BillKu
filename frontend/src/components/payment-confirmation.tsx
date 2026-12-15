"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowRight, CircleCheck } from "lucide-react";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { API_BASE_URL, authService } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { receiptPath, type PublicReceiptDocument } from "@/lib/receipts";

export interface RecordedPayment {
  id: string;
  invoiceId: string;
  receiptPublicId: string | null;
  amount: number;
  excessAmount?: number;
  amountExact?: string;
  currencyCode: string;
  currencyMinorUnit?: number;
}

export function PaymentConfirmation({ invoiceId, paymentId, initialPayment, returnHref, returnLabel }: {
  invoiceId: string; paymentId: string; initialPayment?: RecordedPayment;
  returnHref: string; returnLabel: "continueAging" | "continueOverdue" | "continueDashboard" | "viewPayments";
}) {
  const t = useTranslations("paymentNew");
  const balances = useTranslations("customerBalances");
  const english = useLocale() === "en";
  const { role } = useAuth();
  const r = useTranslations("paymentReceipt");
  const common = useTranslations("common");
  const [payment, setPayment] = useState(initialPayment);
  const [receipt, setReceipt] = useState<PublicReceiptDocument | null>(null);
  const [error, setError] = useState<"missing" | "load" | null>(null);
  const [revision, setRevision] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        let recorded = initialPayment;
        if (!recorded) {
          // A reload starts with private IDs only. Check this workspace before showing a receipt.
          const response = await authService.fetchWithAuth("/invoices/" + encodeURIComponent(invoiceId) + "/payments", {
            signal, cache: "no-store",
          });
          if (response.status === 404 || response.status === 403) {
            if (!signal.aborted) setError("missing");
            return;
          }
          if (!response.ok) throw new Error();
          const { data } = await response.json();
          recorded = data.find((entry: RecordedPayment) => entry.id === paymentId && entry.invoiceId === invoiceId);
          if (signal.aborted) return;
          if (!recorded) { setError("missing"); return; }
          setPayment(recorded);
        }
        if (!recorded.receiptPublicId) throw new Error();
        const response = await fetch(API_BASE_URL + "/receipts/public/" + encodeURIComponent(recorded.receiptPublicId), {
          signal, cache: "no-store", credentials: "omit",
        });
        if (!response.ok) throw new Error();
        const { data } = await response.json() as { data: PublicReceiptDocument };
        if (data.publicId !== recorded.receiptPublicId || data.currencyCode !== recorded.currencyCode ||
          (data.status !== "cancelled" && String(data.amount) !== String(recorded.amountExact ?? recorded.amount))) throw new Error();
        if (!signal.aborted) setReceipt(data);
      } catch {
        if (!signal.aborted) setError("load");
      }
    }
    void load();
    return () => controller.abort();
  }, [initialPayment, invoiceId, paymentId, revision]);

  useEffect(() => {
    if (payment) heading.current?.focus();
  }, [payment]);

  function retry() {
    setError(null);
    setRevision(n => n + 1);
  }

  const onward = <Button asChild variant="outline" className="min-h-11 w-full sm:w-auto">
    <Link href={returnHref} replace>
      {t(returnLabel)} <ArrowRight aria-hidden="true" />
    </Link>
  </Button>;
  if (!payment) return <section className="mx-auto w-full max-w-xl space-y-4 py-4">
    {error ? <>
      <h1 className="text-2xl font-semibold" role="alert">{t(error === "missing" ? "confirmationUnavailable" : "failedLoadData")}</h1>
      {error === "load" && <Button type="button" onClick={retry}>{common("tryAgain")}</Button>}
    </> : <p role="status">{common("loading")}</p>}
    {onward}
  </section>;

  if (receipt?.status === "cancelled") return <section className="mx-auto w-full max-w-xl space-y-4 py-4">
    <h1 className="text-2xl font-semibold">{r("cancelledTitle")}</h1>
    <Button asChild className="min-h-11"><Link href={receiptPath(receipt.publicId)}>{r("open")}</Link></Button>
    {onward}
  </section>;

  const digits = receipt?.currencyMinorUnit ?? payment.currencyMinorUnit;
  const money = (value: MinorAmount) => formatMoney(value, payment.currencyCode, digits);
  const excess = payment.excessAmount ?? 0;
  return <section className="mx-auto w-full max-w-xl space-y-5 py-2">
    <header className="flex items-center gap-3">
      <CircleCheck className="size-6 shrink-0 text-primary" aria-hidden="true" />
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none sm:text-3xl">{t("confirmedTitle")}</h1>
    </header>
    <div className="bk-paper bk-tear space-y-4 px-4 py-6 sm:px-7 sm:py-8">
      <dl className="space-y-3">
        {digits !== undefined && <div className="border-b border-dashed pb-4 text-center">
          <dt className="text-sm text-muted-foreground">{r("received")}</dt>
          <dd className="bk-amount mt-1 text-4xl font-bold tracking-tight text-primary">{money(payment.amountExact ?? payment.amount)}</dd>
        </div>}
        {digits !== undefined && excess > 0 && <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-sm">{english ? "Applied to this invoice" : "Untuk pelunasan faktur"}</dt>
            <dd className="wrap-anywhere font-medium tabular-nums">{money(payment.amount - excess)}</dd>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-sm">{english ? "Added to customer credit" : "Ditambahkan ke saldo pelanggan"}</dt>
            <dd className="wrap-anywhere font-medium tabular-nums">{money(excess)}</dd>
          </div>
        </>}
        {receipt && <>
          {receipt.remainingAfter !== null && <div className="flex flex-wrap items-baseline justify-between gap-x-4 border-b pb-3">
            <dt className="text-sm">{r("remainingAfter")}</dt>
            <dd className="wrap-anywhere font-semibold tabular-nums">{money(receipt.remainingAfter)}</dd>
          </div>}
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-sm text-muted-foreground">{r("invoice")}</dt>
            <dd className="wrap-anywhere text-sm font-medium">{receipt.invoiceNumber}</dd>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-sm text-muted-foreground">{r("payer")}</dt>
            <dd className="wrap-anywhere text-sm font-medium">{receipt.customerName}</dd>
          </div>
        </>}
      </dl>
      {receipt ? <CustomerDocumentLinks key={receipt.publicId} kind="receiptConfirmation" receipt={receipt} /> :
        error ? <div className="space-y-2">
          <p role="alert" className="text-sm">{t("receiptLoadFailed")}</p>
          <Button type="button" variant="outline" onClick={retry}>{common("tryAgain")}</Button>
        </div> : <p role="status" className="text-sm text-muted-foreground">{common("loading")}</p>}
    </div>
    {excess > 0 && role === "owner" && <Button asChild variant="outline" className="min-h-11 w-full">
      <Link href={"/dashboard/payments/customer-balances?source=" + encodeURIComponent(invoiceId)}>
        {balances("manage")} <ArrowRight aria-hidden="true" />
      </Link>
    </Button>}
    {onward}
  </section>;
}
