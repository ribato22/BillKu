"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ArrowLeft, Save, Loader2, Receipt } from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, minorUnits, toMinorUnits } from "@/lib/money";
import { getInvoiceList, invoiceListHref, payableStatuses, type InvoiceListItem } from "@/lib/invoice-list";
import { agingReportHref, isAgingKey } from "@/lib/receivables-aging";
import { useAuth } from "@/components/auth-provider";
import { PaymentConfirmation, type RecordedPayment } from "@/components/payment-confirmation";
import { CashAccountPicker } from "@/components/cash-account-picker";

function readPendingAccount(invoiceId: string) {
  const key = `billku:payment-attempt:${authService.getCacheScope()}:${invoiceId}`;
  try {
    if (sessionStorage.getItem(key)) return sessionStorage.getItem(key + ":account") ?? "";
  } catch { /* Private storage may be unavailable. */ }
}

function NewPaymentPageContent() {
  const { business, user } = useAuth();
  const params = useSearchParams();
  const router = useRouter();
  const [saved, setSaved] = useState<{ scope: string; payment: RecordedPayment } | null>(null);
  const preselectedInvoiceId = params.get("invoiceId") ?? "";
  const paymentId = params.get("paymentId");
  const currency = params.get("currencyCode") ?? "";
  const search = params.get("q") ?? "";
  const origin = preselectedInvoiceId && /^[A-Z]{3}$/.test(currency) ? params.get("from") : null;
  const key = params.get("aging");
  const aging = origin === "receivables" && isAgingKey(key) ? key : null;
  const returnHref = aging ? agingReportHref(aging, currency)
    : origin === "dashboard" ? "/dashboard?currencyCode=" + currency
    : origin === "overdue" ? invoiceListHref("overdue", currency, search) : "/dashboard/payments";
  if (!business || !user) return null;
  const scope = `${user.id}:${business.id}`;
  if (paymentId) {
    const initialPayment = saved?.scope === scope && saved.payment.id === paymentId &&
      saved.payment.invoiceId === preselectedInvoiceId ? saved.payment : undefined;
    return <PaymentConfirmation key={`${scope}:${preselectedInvoiceId}:${paymentId}`}
      invoiceId={preselectedInvoiceId} paymentId={paymentId} initialPayment={initialPayment}
      returnHref={returnHref} returnLabel={aging ? "continueAging" : origin === "dashboard" ? "continueDashboard"
        : origin === "overdue" ? "continueOverdue" : "viewPayments"} />;
  }
  function openConfirmation(payment: RecordedPayment) {
    setSaved({ scope, payment });
    const query = new URLSearchParams({ invoiceId: payment.invoiceId, paymentId: payment.id });
    if (aging) {
      query.set("from", "receivables");
      query.set("aging", aging);
      query.set("currencyCode", currency);
    } else if (origin === "overdue" || origin === "dashboard") {
      query.set("from", origin);
      query.set("currencyCode", currency);
      if (origin === "overdue" && search) query.set("q", search);
    }
    router.replace("/dashboard/payments/new?" + query.toString());
  }
  const currencyFilter = !preselectedInvoiceId && /^[A-Z]{3}$/.test(currency) ? currency : undefined;
  return <PaymentForm key={`${scope}:${preselectedInvoiceId}:${currencyFilter ?? ""}`} preselectedInvoiceId={preselectedInvoiceId} currencyFilter={currencyFilter}
    returnHref={returnHref} onRecorded={openConfirmation} />;
}

function PaymentForm({ preselectedInvoiceId, currencyFilter, returnHref, onRecorded }: {
  preselectedInvoiceId: string; currencyFilter?: string; returnHref: string; onRecorded: (payment: RecordedPayment) => void;
}) {
  const t = useTranslations("paymentNew");
  const english = useLocale() === "en";
  const gateway = useTranslations("pendingGateway");
  const tc = useTranslations("common");
  const router = useRouter();
  const [invoices, setInvoices] = useState<InvoiceListItem[] | null>(null);
  const [listError, setListError] = useState(false);
  const [reloadList, setReloadList] = useState(0);
  const [invoiceId, setInvoiceId] = useState(preselectedInvoiceId);
  const [balance, setBalance] = useState<{
    id: string; remaining: number; amount: string; pending?: boolean; saveExcess?: boolean; rechecking?: boolean;
  } | null>(null);
  const [balanceError, setBalanceError] = useState(false);
  const [reloadBalance, setReloadBalance] = useState(0);
  const [saving, setSaving] = useState(false);
  const [unconfirmedInvoiceId, setUnconfirmedInvoiceId] = useState("");
  const mounted = useRef(false);
  const pendingAttempts = useRef(new Map<string, string>());
  const [paymentDate, setPaymentDate] = useState(() => jakartaDay.format(new Date()));
  const [paymentMethod, setPaymentMethod] = useState("transfer");
  const [cashAccountId, setCashAccountId] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    getInvoiceList(payableStatuses, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setInvoices(data.filter((invoice) => Number(invoice.remaining) > 0 && (!currencyFilter || invoice.currencyCode === currencyFilter)));
        if (preselectedInvoiceId) {
          const account = readPendingAccount(preselectedInvoiceId);
          if (account !== undefined) {
            setUnconfirmedInvoiceId(preselectedInvoiceId);
            setCashAccountId(account);
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setListError(true);
      });
    return () => controller.abort();
  }, [reloadList, preselectedInvoiceId, currencyFilter]);

  const selectedInvoice = invoices?.find((invoice) => invoice.id === invoiceId);
  const currency = selectedInvoice?.currencyCode ?? currencyFilter ?? "IDR";
  const digits = selectedInvoice?.currencyMinorUnit ?? minorUnits(currency);
  const money = (value: number) => formatMoney(value, currency, digits);
  const selectedId = selectedInvoice?.id;
  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    async function loadBalance(id: string) {
      try {
        const response = await authService.fetchWithAuth(`/invoices/${id}/payments/summary`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Failed to load balance");
        const { data } = await response.json();
        if (!Number.isSafeInteger(data?.remaining) || data.remaining < 0) throw new Error("Invalid balance");
        if (!controller.signal.aborted) {
          // Keep the amount actually received on a conflict, but never carry consent to a new split.
          setBalance(previous => ({
            id, remaining: data.remaining, pending: data.pendingPosting === true,
            amount: previous?.id === id && previous.rechecking && data.remaining > 0
              ? previous.amount : String(data.remaining / 10 ** digits),
          }));
        }
      } catch {
        if (!controller.signal.aborted) setBalanceError(true);
      }
    }
    void loadBalance(selectedId);
    return () => controller.abort();
  }, [selectedId, digits, reloadBalance]);

  function handleInvoiceChange(id: string) {
    setBalance(null);
    setBalanceError(false);
    const account = readPendingAccount(id);
    setUnconfirmedInvoiceId(account !== undefined ? id : "");
    setCashAccountId(account ?? "");
    setInvoiceId(id);
  }

  const pending = selectedInvoice?.pendingPosting || (balance?.id === selectedId && balance?.pending);
  const remainingBalance = !pending && !balance?.rechecking && balance?.id === selectedId ? balance?.remaining : undefined;
  const amount = !pending && balance?.id === selectedId ? balance?.amount ?? "" : "";
  const amountNum = toMinorUnits(amount, digits);
  const excess = remainingBalance !== undefined && remainingBalance > 0 && amountNum > remainingBalance
    ? amountNum - remainingBalance : 0;
  const canSave = remainingBalance !== undefined && remainingBalance > 0 && Number.isSafeInteger(amountNum)
    && amountNum > 0 && (!excess || balance?.saveExcess === true) && Boolean(paymentDate);

  async function handleSubmit() {
    if (!canSave || saving) return;

    const scope = authService.getCacheScope();
    const storageKey = `billku:payment-attempt:${scope}:${invoiceId}`;
    // A lost response can leave a committed installment on the server. Keep its key across retries and reloads.
    let idempotencyKey = pendingAttempts.current.get(storageKey);
    try { idempotencyKey ??= sessionStorage.getItem(storageKey) || undefined; } catch { /* Private storage may be unavailable. */ }
    idempotencyKey ??= generateId();
    pendingAttempts.current.set(storageKey, idempotencyKey);
    try {
      sessionStorage.setItem(storageKey, idempotencyKey);
      sessionStorage.setItem(storageKey + ":account", cashAccountId);
    } catch { /* The current form can still retry. */ }
    function clearAttempt() {
      pendingAttempts.current.delete(storageKey);
      try {
        sessionStorage.removeItem(storageKey);
        sessionStorage.removeItem(storageKey + ":account");
      } catch { /* No persisted attempt. */ }
    }
    let responseStatus = 0;
    try {
      setSaving(true);

      // Map frontend field names to backend field names
      const paymentPayload = {
        idempotencyKey,
        date: paymentDate,
        amount: amountNum,
        ...(excess > 0 && { saveExcess: true, expectedRemaining: remainingBalance }),
        method: paymentMethod,
        cashAccountId: cashAccountId || undefined,
        note: notes || undefined,
      };

      // Call backend API directly so invoice status updates immediately
      const res = await authService.fetchWithAuth(`/invoices/${invoiceId}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(paymentPayload),
      });
      responseStatus = res.status;

      if (!res.ok) {
        if (res.status === 400 || res.status === 409) {
          clearAttempt();
          setUnconfirmedInvoiceId("");
          setBalance(excess && balance ? { ...balance, saveExcess: false, rechecking: true } : null);
          setReloadBalance((n) => n + 1);
        }
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || t("failedRecord"));
      }

      const result = await res.json().catch(() => null);
      clearAttempt();
      if (!mounted.current || authService.getCacheScope() !== scope) return;
      const payment = result?.data;
      if (typeof payment?.id !== "string" || !payment.id || payment.invoiceId !== invoiceId ||
        payment.amount !== amountNum || payment.currencyCode !== currency) {
        // A successful write must never turn into another payment when its response is incomplete.
        toast.success(t("paymentRecorded"), { description: t("findReceipt") });
        router.replace("/dashboard/payments");
        return;
      }
      onRecorded({ ...payment, currencyMinorUnit: digits });
    } catch (error) {
      if (!mounted.current || authService.getCacheScope() !== scope) return;
      if (!responseStatus || responseStatus === 408 || responseStatus >= 500) {
        setUnconfirmedInvoiceId(invoiceId);
      } else {
        toast.error(error instanceof Error ? error.message : t("failedRecord"));
      }
      setSaving(false);
    }
  }

  if (listError) {
    return (
      <div role="alert" className="space-y-3">
        <p>{t("failedLoadData")}</p>
        <Button variant="outline" onClick={() => { setListError(false); setReloadList((n) => n + 1); }}>
          {tc("tryAgain")}
        </Button>
      </div>
    );
  }

  if (!invoices) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button asChild variant="ghost" size="icon" className="size-11 shrink-0">
          <Link href={returnHref} aria-label={tc("back")}>
            <ArrowLeft aria-hidden className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            {t("title")}
          </h1>
          <p className="text-muted-foreground">
            {t("subtitle")}
          </p>
        </div>
      </div>

      {unconfirmedInvoiceId === invoiceId && invoiceId && <div role="alert" className="space-y-1 rounded-lg border p-3 text-sm">
        <p>{t("saveUnconfirmed")}</p>
        <Link href={"/dashboard/invoices/" + encodeURIComponent(invoiceId)} target="_blank" rel="noopener"
          className="inline-flex min-h-11 items-center font-medium text-primary underline">{t("checkInvoice")}</Link>
      </div>}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Main Form */}
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>{t("paymentDetails")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Invoice Selection */}
              <div className="space-y-2">
                <Label htmlFor="invoice">{t("invoiceLabel")}</Label>
                <Select value={selectedId ?? ""} onValueChange={handleInvoiceChange} disabled={saving}>
                  <SelectTrigger id="invoice" className="w-full min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate">
                    <SelectValue placeholder={t("invoicePlaceholder")} />
                  </SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                    {invoices.length === 0 ? (
                      <div className="p-4 text-center text-muted-foreground">
                        {t("noUnpaidInvoices")}
                      </div>
                    ) : (
                      invoices.map((invoice) => (
                        <SelectItem key={invoice.id} value={invoice.id} className="whitespace-normal break-words">
                          {invoice.invoiceNumber} - {invoice.customer?.name || "—"} (
                          {formatMoney(invoice.total, invoice.currencyCode, invoice.currencyMinorUnit)})
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
              </div>

              {/* Amount */}
              <div className="space-y-2">
                <Label htmlFor="amount">{t("amountLabel")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    {currency}
                  </span>
                  <Input
                    id="amount"
                    type="number"
                    min={10 ** -digits}
                    step={10 ** -digits}
                    disabled={!remainingBalance || saving}
                    value={amount}
                    onChange={(e) => { if (balance) setBalance({ ...balance, amount: e.target.value, saveExcess: false }); }}
                    className="pl-14"
                    placeholder="0"
                  />
                </div>
                {pending && <div role="status" className="space-y-2 text-sm">
                  <p>{gateway("owner")}</p>
                  <Button asChild variant="outline" className="min-h-11"><Link href="/dashboard/payments">{gateway("review")}</Link></Button>
                </div>}
                {balanceError && (
                  <div role="alert" className="flex items-center gap-2 text-sm">
                    {t("balanceUnavailable")}
                    <Button variant="outline" size="sm" onClick={() => { setBalanceError(false); setReloadBalance((n) => n + 1); }}>
                      {tc("tryAgain")}
                    </Button>
                  </div>
                )}
                {remainingBalance === 0 && <p role="status" className="text-sm">
                  {english ? "This invoice is already settled." : "Faktur ini sudah lunas."}
                </p>}
                {balance && excess > 0 && (
                  <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm">
                    <p aria-live="polite" className="wrap-anywhere">
                      {english ? "The outstanding amount is " : "Sisa tagihan "}
                      <strong className="tabular-nums">{money(amountNum - excess)}</strong>.
                      {english ? " The overpayment is " : " Kelebihan pembayaran "}
                      <strong className="tabular-nums">{money(excess)}</strong>.
                    </p>
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 font-medium">
                      <input type="checkbox" className="size-5 shrink-0 accent-primary"
                        checked={balance.saveExcess === true} disabled={saving}
                        onChange={e => setBalance({ ...balance, saveExcess: e.target.checked })} />
                      <span className="wrap-anywhere">{english ? "Save the excess as customer credit" : "Simpan kelebihan sebagai saldo pelanggan"}</span>
                    </label>
                  </div>
                )}
                {amount && !Number.isSafeInteger(amountNum) && (
                  <p role="alert" className="text-sm text-destructive">
                    {t("enterValidAmount")}
                  </p>
                )}
              </div>

              {/* Payment Date */}
              <div className="space-y-2">
                <Label htmlFor="paymentDate">{t("paymentDate")}</Label>
                <Input
                  id="paymentDate"
                  type="date"
                  value={paymentDate}
                    disabled={saving}
                  onChange={(e) => setPaymentDate(e.target.value)}
                />
              </div>

              {/* Payment Method */}
              <div className="space-y-2">
                <Label htmlFor="method">{t("paymentMethod")}</Label>
                <Select
                  value={paymentMethod}
                  onValueChange={setPaymentMethod}
                  disabled={saving}
                >
                  <SelectTrigger id="method">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="transfer">{t("methodTransfer")}</SelectItem>
                    <SelectItem value="cash">{t("methodCash")}</SelectItem>
                    <SelectItem value="qris">{t("methodQris")}</SelectItem>
                    <SelectItem value="other">{t("methodOther")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {selectedInvoice && <CashAccountPicker key={currency} direction="incoming" currencyCode={currency}
                date={paymentDate} value={cashAccountId} onChange={setCashAccountId} disabled={saving} />}

              {/* Notes */}
              <div className="space-y-2">
                <Label htmlFor="notes">{t("notesLabel")}</Label>
                <Textarea
                  id="notes"
                  placeholder={t("notesPlaceholder")}
                  value={notes}
                  disabled={saving}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                />
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Summary Sidebar */}
        <div className="min-w-0 space-y-6">
          {selectedInvoice ? (
            <Card>
              <CardHeader>
                <CardTitle className="bk-code flex items-center gap-2 wrap-anywhere">
                  <Receipt className="size-5 shrink-0 text-primary" />
                  {selectedInvoice.invoiceNumber}
                </CardTitle>
              </CardHeader>
              <CardContent className="bk-amount space-y-4 wrap-anywhere [&>div]:flex-wrap [&>div]:gap-x-3 [&>div>span:last-child]:ml-auto [&>div>span:last-child]:text-right">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t("totalBill")}</span>
                  <span className="font-medium">
                    {money(selectedInvoice.total)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t("remainingBill")}</span>
                  <span className="font-bold text-primary">
                    {remainingBalance !== undefined ? money(remainingBalance) : "—"}
                  </span>
                </div>
                {amountNum > 0 && remainingBalance !== undefined && (
                  <>
                    <div className="bk-perforation flex justify-between pt-4">
                      <span className="text-muted-foreground">{excess > 0
                        ? (english ? "Applied to this invoice" : "Untuk pelunasan faktur") : t("paymentAmount")}</span>
                      <span className="font-medium text-primary">
                        - {money(amountNum - excess)}
                      </span>
                    </div>
                    <div className="bk-total flex justify-between pt-3 text-lg">
                      <span>{t("remainingAfter")}</span>
                      <span>
                        {money(
                          Math.max(0, remainingBalance - amountNum)
                        )}
                      </span>
                    </div>
                    {excess > 0 && <div className="flex justify-between border-t pt-4">
                      <span>{english ? "Customer credit" : "Saldo pelanggan"}</span>
                      <span className="font-medium text-primary">+ {money(excess)}</span>
                    </div>}
                  </>
                )}

                <Button
                  className="min-h-11 w-full"
                  size="lg"
                  onClick={handleSubmit}
                  disabled={saving || !canSave}
                >
                  <Save className="mr-2 h-4 w-4" />
                  {saving ? t("saving") : t("savePayment")}
                </Button>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="py-8 text-center text-muted-foreground">
                <Receipt className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>{t("selectInvoiceHint")}</p>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

export default function NewPaymentPage() {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    }>
      <NewPaymentPageContent />
    </Suspense>
  );
}
