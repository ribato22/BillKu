"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { minorUnits, toMinorUnits } from "@/lib/money";
import { jakartaDay, type HistoryPayment } from "@/lib/payment-history";
import { receiptDate } from "@/lib/receipts";
import { paymentMethods, type ManualCorrectionAttempt } from "./manual-correction-attempt";
import { money, pageSize, Pagination, useLedgerPage } from "./reconciliation/reconciliation";

type Invoice = { id: string; invoiceNumber: string; customerName: string };
type Candidate = Invoice & { remaining: number };
type Impact = Invoice & { before: number; after: number };
type Posting = {
  date: string; method: HistoryPayment["method"]; account: string | null;
  cashAccountId: string | null; delta: number;
};
type Review = {
  source: Impact; target: Impact | null; amount: number; originalAmount: number;
  cashBefore: Posting; cashAfter: Posting;
  currencyCode: string; currencyMinorUnit: number; reviewVersion: string;
};

function DestinationPicker({ path, selected, onSelect, format }: {
  path: string; selected: Candidate | null; onSelect: (item: Candidate | null) => void; format: (amount: number) => string;
}) {
  const id = useLocale() === "id";
  const common = useTranslations("common");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const params = new URLSearchParams({ q: search, page: String(page), pageSize: String(pageSize) });
  const result = useLedgerPage<Candidate>(path + "/candidates?" + params, revision);
  const list = search === query.trim() ? result : null;
  return <div className="space-y-2">
    <Label htmlFor="manual-target">{id ? "Cari faktur tujuan" : "Search for a destination invoice"}</Label>
    <Input id="manual-target" autoComplete="off" maxLength={128} value={query}
      placeholder={id ? "Nomor faktur atau nama pelanggan" : "Invoice number or customer name"}
      onChange={event => { setQuery(event.target.value); setPage(1); onSelect(null); }} />
    {!list ? <p role="status">{common("loading")}</p> :
      list.error ? <div>
        <p role="alert">{id ? "Faktur tujuan gagal dimuat." : "Could not load destination invoices."}</p>
        <Button type="button" variant="link" onClick={() => setRevision(v => v + 1)}>{common("tryAgain")}</Button>
      </div> :
      !list.total ? <p role="status" className="text-muted-foreground">
        {id ? "Tidak ada faktur yang cocok dengan sisa tagihan dalam mata uang ini." : "No matching invoices with an outstanding balance in this currency."}
      </p> : <>
        <fieldset className="max-h-48 min-w-0 divide-y overflow-y-auto rounded-md border">
          <legend className="sr-only">{id ? "Faktur tujuan" : "Destination invoice"}</legend>
          {list.data.map(item => <label key={item.id} className="flex cursor-pointer items-start gap-3 px-3 py-2 has-checked:bg-accent">
            <input type="radio" name="manual-destination" className="mt-1 size-4 shrink-0 accent-primary" value={item.id}
              checked={selected?.id === item.id} onChange={() => onSelect(item)} />
            <span className="min-w-0">
              <span className="block"><strong>{item.invoiceNumber}</strong> · {item.customerName}</span>
              <span className="tabular-nums">{id ? "Sisa tagihan" : "Balance due"} {format(item.remaining)}</span>
            </span>
          </label>)}
        </fieldset>
        <Pagination total={list.total} page={page} onPage={next => { onSelect(null); setPage(next); }} />
      </>}
  </div>;
}

function BalanceReview({ invoice, title, format }: { invoice: Impact; title: string; format: (value: number) => string }) {
  const id = useLocale() === "id";
  return <section aria-label={title} className="min-w-0 space-y-1 rounded-md border p-3">
    <h3 className="text-muted-foreground">{title}</h3>
    <p className="font-semibold">{invoice.invoiceNumber}</p>
    <p>{invoice.customerName}</p>
    <dl className="space-y-1 border-t border-dashed pt-2 tabular-nums">
      <div className="flex flex-wrap justify-between gap-x-2">
        <dt>{id ? "Sisa sebelum" : "Due before"}</dt><dd>{format(invoice.before)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-2 font-semibold">
        <dt>{id ? "Sisa sesudah" : "Due after"}</dt><dd>{format(invoice.after)}</dd>
      </div>
    </dl>
  </section>;
}

export function ManualCorrectionDialog({ payment, onClose, onSubmit }: {
  payment: HistoryPayment; onClose: () => void; onSubmit: (attempt: ManualCorrectionAttempt) => Promise<void>;
}) {
  const locale = useLocale();
  const id = locale === "id";
  const common = useTranslations("common");
  const receipt = useTranslations("paymentReceipt");
  const { isOnline } = useSync();
  const path = "/invoices/" + encodeURIComponent(payment.invoiceId) + "/payments/" + encodeURIComponent(payment.id) + "/correction";
  const digits = payment.currencyMinorUnit ?? minorUnits(payment.currencyCode);
  const format = (value: number) => money(value, { currencyCode: payment.currencyCode, currencyMinorUnit: digits }, locale);
  const original = String(payment.amount).padStart(digits + 1, "0");
  const [input, setInput] = useState(digits ? original.slice(0, -digits) + (id ? "," : ".") + original.slice(-digits) : original);
  const [move, setMove] = useState(false);
  const originalDate = jakartaDay.format(new Date(payment.date));
  const [date, setDate] = useState(originalDate);
  const [method, setMethod] = useState(payment.method);
  const [account, setAccount] = useState(payment.cashAccountId ?? "");
  const today = jakartaDay.format(new Date());
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const amount = toMinorUnits(input.trim().replace(",", "."), digits);
  const tooHigh = selected && amount > selected.remaining;
  const changes = {
    ...(date !== originalDate && { date }),
    ...(method !== payment.method && { method }),
    ...(account !== (payment.cashAccountId ?? "") && { cashAccountId: account || null }),
  };
  const valid = amount > 0 && !tooHigh && !!date && (date === originalDate || date <= today) && !!reason.trim() &&
    (move ? !!selected : amount !== payment.amount || Object.keys(changes).length > 0);
  const canSubmit = valid && isOnline && (!review?.target || checked);
  const targetInvoiceId = selected?.id ?? payment.invoiceId;

  useEffect(() => {
    content.current?.scrollTo(0, 0);
    heading.current?.focus();
  }, [review]);
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !canSubmit || !navigator.onLine) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (review) {
        await onSubmit({
          sourceInvoiceId: payment.invoiceId, sourceInvoiceNumber: payment.invoiceNumber, paymentId: payment.id, date: payment.date,
          targetInvoiceNumber: (review.target ?? review.source).invoiceNumber, currencyCode: review.currencyCode,
          currencyMinorUnit: review.currencyMinorUnit,
          destination: { date, method, account: review.cashAfter.account },
          body: { targetInvoiceId, amount, ...changes, reviewVersion: review.reviewVersion, reason: reason.trim(), requestId: generateId() },
        });
        return;
      }
      const response = await authService.fetchWithAuth(path + "/preview", {
        method: "POST", body: JSON.stringify({ targetInvoiceId, amount, ...changes }),
      });
      if ([401, 403].includes(response.status)) {
        setError(id ? "Masuk sebagai pemilik usaha untuk mengoreksi pembayaran." : "Sign in as the business owner to correct a payment.");
        return;
      }
      if ([400, 404, 409, 422].includes(response.status)) {
        setError(id ? "Periksa sisa tagihan dan rekening. Tanggal lama dan baru harus berada dalam periode yang masih terbuka." :
          "Check the balance and account. Both dates must be in open periods.");
        return;
      }
      if (!response.ok) throw new Error();
      const { data }: { data: Review } = await response.json();
      if (!/^[a-f0-9]{64}$/.test(data?.reviewVersion) || data.source?.id !== payment.invoiceId || data.originalAmount !== payment.amount ||
          data.currencyCode !== payment.currencyCode || data.currencyMinorUnit !== digits || data.amount !== amount ||
          data.cashBefore?.date !== originalDate || data.cashBefore.method !== payment.method ||
          data.cashBefore.cashAccountId !== (payment.cashAccountId ?? null) || data.cashBefore.delta !== -payment.amount ||
          data.cashAfter?.date !== date || data.cashAfter.method !== method || data.cashAfter.delta !== amount ||
          data.cashAfter.cashAccountId !== (account || null) ||
          (move ? data.target?.id !== targetInvoiceId : data.target !== null) ||
          [data.source, data.target].some(side => side && (!Number.isSafeInteger(side.before) || !Number.isSafeInteger(side.after) ||
            side.before < 0 || side.after < 0))) {
        setError(id ? "Data pembayaran berubah. Muat ulang riwayat sebelum mengoreksi." :
          "Payment details changed. Reload your payment history before making a correction.");
        return;
      }
      setChecked(false);
      setReview(data);
    } catch (cause) {
      setError(review && cause instanceof Error ? cause.message :
        id ? "Tinjauan gagal dimuat. Periksa koneksi lalu coba lagi." : "Could not load the review. Check your connection and retry.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" showCloseButton={!busy}
      onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus(); }}>
      <DialogHeader className="shrink-0 border-b py-4 pr-10 pl-4 text-left sm:pl-6">
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
          {review ? (id ? "Tinjau koreksi" : "Review correction") : (id ? "Koreksi pembayaran" : "Correct payment")}
        </DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {format(payment.amount)} · {receipt("methods." + payment.method)} · {receiptDate(payment.date, locale)}
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="flex min-h-0 flex-col">
        <div ref={content} className="min-h-0 space-y-3 overflow-y-auto px-4 py-4 text-sm wrap-anywhere sm:px-6">
          <fieldset disabled={busy || !!review} hidden={!!review} className="min-w-0 space-y-4" onChange={() => setError("")}>
            <legend className="mb-2"><strong>{payment.invoiceNumber}</strong> · {payment.customerName}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {[false, true].map(value => <label key={String(value)}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 has-checked:border-primary has-checked:bg-accent/40">
                <input type="radio" name="manual-correction-mode" className="size-4 shrink-0 accent-primary" checked={value === move}
                  onChange={() => { setMove(value); setSelected(null); }} />
                {value ? (id ? "Pindahkan ke faktur lain" : "Move to another invoice") :
                  (id ? "Koreksi di faktur ini" : "Correct on this invoice")}
              </label>)}
            </div>
            {move && <DestinationPicker path={path} selected={selected} onSelect={setSelected} format={format} />}
            <div className="space-y-1.5">
              <Label htmlFor="manual-amount">{id ? "Nominal yang benar" : "Correct amount"}</Label>
              <div className="flex items-center gap-2">
                <span>{payment.currencyCode}</span>
                <Input id="manual-amount" required inputMode={digits ? "decimal" : "numeric"} autoComplete="off" value={input}
                  className="text-right tabular-nums" onChange={event => setInput(event.target.value)}
                  aria-invalid={!!input && (!(amount > 0) || !!tooHigh)} aria-describedby="manual-amount-hint" />
              </div>
              <p id="manual-amount-hint" className={"text-xs " + (tooHigh || (input && !(amount > 0)) ? "text-destructive" : "text-muted-foreground")}>
                {tooHigh ? (id ? "Nominal melebihi sisa tagihan " : "Amount exceeds the balance due of ") + format(selected.remaining) :
                  !digits ? (id ? "Gunakan angka bulat di atas nol, misalnya 125000." : "Enter a positive whole number, such as 125000.") :
                    id ? "Masukkan nominal positif tanpa pemisah ribuan. Maksimal " + digits + " desimal." :
                      "Enter a positive amount without grouping separators. Up to " + digits + " decimal places."}
              </p>
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid min-w-0 grid-cols-1 gap-2">
                <Label htmlFor="manual-date">{id ? "Tanggal pembayaran (WIB)" : "Payment date (WIB)"}</Label>
                <Input id="manual-date" type="date" required value={date} max={originalDate > today ? originalDate : today}
                  className="min-h-11 min-w-0" onChange={event => setDate(event.target.value)} />
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-2">
                <Label htmlFor="manual-method">{id ? "Metode pembayaran" : "Payment method"}</Label>
                <select id="manual-method" value={method} className="min-h-11 min-w-0 rounded-md border bg-background px-3"
                  onChange={event => setMethod(event.target.value as Posting["method"])}>
                  {paymentMethods.map(m => <option key={m} value={m}>{receipt("methods." + m)}</option>)}
                </select>
              </div>
            </div>
            <CashAccountPicker direction="incoming" currencyCode={payment.currencyCode} date={date} value={account}
              onChange={setAccount} disabled={busy} />
            <div className="space-y-1.5">
              <Label htmlFor="manual-reason">{id ? "Alasan koreksi" : "Reason for correction"}</Label>
              <Textarea id="manual-reason" required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
            </div>
          </fieldset>
          {review && <>
            <p className="flex flex-wrap justify-between gap-x-2">
              {id ? "Nominal yang benar" : "Correct amount"} <strong className="bk-amount">{format(review.amount)}</strong>
            </p>
            <div className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
              <BalanceReview invoice={review.source} title={id ? "Faktur asal" : "Original invoice"} format={format} />
              {review.target && <BalanceReview invoice={review.target} title={id ? "Faktur tujuan" : "Destination invoice"} format={format} />}
            </div>
            <section aria-labelledby="cash-impact" className="divide-y divide-dashed rounded-md border px-3">
              <h3 id="cash-impact" className="py-2 font-medium">{id ? "Dampak pada Buku Kas" : "Cash book impact"}</h3>
              {[review.cashBefore, review.cashAfter].map((row, i) => <div key={i} className="py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span>{row.account || (id ? "Belum ditentukan" : "Unassigned")}</span>
                  <strong className="bk-amount">{row.delta > 0 ? "+" : "−"}{format(Math.abs(row.delta))}</strong>
                </div>
                <p className="text-xs text-muted-foreground">{receiptDate(row.date, locale)} · {receipt("methods." + row.method)}</p>
              </div>)}
            </section>
            <p className="whitespace-pre-wrap"><span className="text-muted-foreground">{id ? "Alasan koreksi" : "Reason"} · </span>{reason.trim()}</p>
            <p>{id ? "Kuitansi lama akan dibatalkan. Kuitansi pengganti tetap memuat catatan pembayaran semula." :
              "The new receipt will replace the cancelled receipt and keep the original payment note."}</p>
            {review.target && <label className="flex min-h-11 cursor-pointer items-start gap-3 font-medium">
              <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={checked} required disabled={busy}
                onChange={event => setChecked(event.target.checked)} />
              {id ? "Saya sudah memeriksa pelanggan dan faktur tujuan." : "I have checked the customer and destination invoice."}
            </label>}
          </>}
          {(!isOnline || error) && <p ref={alert} role="alert" tabIndex={-1} className="rounded-md border border-destructive/40 p-3 outline-none">
            {isOnline ? error : id ? "Hubungkan kembali internet untuk melanjutkan koreksi." : "Reconnect to the internet to continue."}
          </p>}
        </div>
        <DialogFooter className="shrink-0 border-t px-4 py-3 sm:px-6">
          <Button type="button" className="min-h-11" variant="outline" disabled={busy}
            onClick={() => { if (review) { setReview(null); setError(""); } else onClose(); }}>
            {review ? (id ? "Ubah pilihan" : "Edit choices") : common("cancel")}
          </Button>
          <Button type="submit" className="min-h-11" disabled={!canSubmit || busy}>
            {busy ? common("loading") : review ? (id ? "Konfirmasi koreksi" : "Confirm correction") : (id ? "Tinjau koreksi" : "Review correction")}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
