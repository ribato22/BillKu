"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { BankDate, base, money, pageSize, Pagination, useLedgerPage, type BankEntry } from "./reconciliation";

type Receipt = {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string;
  receiptNumber: string;
  customerId: string;
  customerName: string;
  paymentDate: string;
  amount: number;
};

type Review = { reviewVersion: string; lines: Receipt[] };

function ReceiptPicker({ path, entry, selected, toggle, busy }: {
  path: string; entry: BankEntry; selected: Receipt[]; toggle: (value: Receipt) => void; busy: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const bank = useTranslations("bankReconciliation");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const params = new URLSearchParams({ q: search, page: String(page), pageSize: String(pageSize) });
  const result = useLedgerPage<Receipt>(path + "/receipt-candidates?" + params, revision);
  const list = search === query.trim() ? result : null;
  const left = entry.amount - selected.reduce((sum, r) => sum + r.amount, 0);
  return <>
    <p>{t("Pilih 2–20 kuitansi dari satu pelanggan, masing-masing untuk faktur berbeda. Tanggal pembayaran boleh berselisih hingga 3 hari dari mutasi.",
      "Select 2–20 receipts for different invoices from one customer. Payment dates can be up to three days from the deposit.")}</p>
    <label className="grid gap-1.5">{t("Cari kuitansi, faktur, atau pelanggan", "Find receipt, invoice or customer")}
      <Input value={query} maxLength={128} disabled={busy} onChange={e => { setPage(1); setQuery(e.target.value); }} />
    </label>
    {!list ? <p role="status">{bank("loading")}</p> : list.error ?
      <p role="alert">{bank("loadError")} <Button variant="outline" onClick={() => setRevision(v => v + 1)}>{t("Coba lagi", "Retry")}</Button></p> :
      !list.total ? <p role="status">{t("Tidak ada kuitansi yang cocok.", "No eligible receipts.")}</p> :
      <fieldset className="min-w-0 divide-y" disabled={busy}>
        {list.data.map(item => {
          const checked = selected.some(r => r.paymentId === item.paymentId);
          const disabled = !checked && (selected.length >= 20 || item.amount > left ||
            selected.some(r => r.customerId !== item.customerId || r.invoiceId === item.invoiceId));
          return <label key={item.paymentId} className={"flex items-start gap-3 py-3 " + (disabled ? "opacity-60" : "cursor-pointer")}>
            <input type="checkbox" className="mt-1 size-4 shrink-0 accent-primary" checked={checked} disabled={disabled} onChange={() => toggle(item)} />
            <span className="min-w-0 grow wrap-anywhere">
              <span className="flex flex-wrap justify-between gap-x-2 font-medium"><span>{item.invoiceNumber}</span>
                <span className="tabular-nums">{money(item.amount, entry, locale)}</span></span>
              <span className="block">{item.customerName}</span>
              <span className="bk-code text-xs">{item.receiptNumber}</span>
              <BankDate date={item.paymentDate} statementDate={entry.date} payment />
            </span>
          </label>;
        })}
        <Pagination total={list.total} page={page} onPage={setPage} />
      </fieldset>}
  </>;
}

export default function ReceiptDialog({ entry, onClose, onSaved, onReload }: {
  entry: BankEntry; onClose: () => void; onSaved: () => void; onReload: () => void;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const bank = useTranslations("bankReconciliation");
  const correction = useTranslations("bankCorrection");
  const { isOnline } = useSync();
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<Receipt[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const path = base + "/" + encodeURIComponent(entry.id);
  const unlink = entry.recordKind === "receipts";
  const left = entry.amount - selected.reduce((sum, r) => sum + r.amount, 0);
  const valid = unlink ? !!reason.trim() : left === 0 && selected.length >= 2;

  function toggle(item: Receipt) {
    setSelected(rows => rows.some(r => r.paymentId === item.paymentId)
      ? rows.filter(r => r.paymentId !== item.paymentId) : [...rows, item]);
  }

  async function confirm() {
    if (busy || error || !valid || !navigator.onLine) return;
    setBusy(true);
    try {
      const response = await authService.fetchWithAuth(path + "/receipts" + (review ? "" : "/preview"), {
        method: "POST", body: JSON.stringify({
          expectedVersion: entry.version, paymentIds: selected.map(r => r.paymentId),
          ...(review && { reviewVersion: review.reviewVersion, ...(unlink && { reason: reason.trim() }) }),
        }),
      });
      if (response.status === 403) setError(correction("denied"));
      else if ([400, 404, 409, 422].includes(response.status)) setError(bank("changed"));
      else if (!response.ok) throw Error();
      else if (review) onSaved();
      else {
        const { data } = await response.json();
        if (!data?.reviewVersion || !Array.isArray(data.lines) || data.lines.length < 2) throw Error();
        setReview(data);
        heading.current?.focus();
      }
    } catch { setError(review ? bank("uncertain") : bank("loadError")); }
    finally { setBusy(false); }
  }

  const close = error ? onReload : onClose;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      showCloseButton={!busy} onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
          {unlink ? t("Lepas tautan kuitansi", "Unlink receipts") : t("Tautkan beberapa kuitansi", "Link multiple receipts")}
        </DialogTitle>
        <DialogDescription className="wrap-anywhere">{bank("transactionContext", {
          amount: money(entry.amount, entry, locale), account: entry.account, reference: entry.reference,
        })}</DialogDescription>
      </DialogHeader>
      <div key={review ? "review" : "select"} className="min-h-0 space-y-3 overflow-y-auto p-5 text-sm wrap-anywhere">
        {error ? <p role="alert" className="text-destructive">{error}</p> : <>
          <BankDate date={entry.date} />
          {review || unlink ? <>
            <p>{t("Hanya tautan mutasi yang berubah. Pembayaran, saldo faktur, dan kuitansi tetap sama.",
              "Only the bank match changes. Payments, invoice balances and receipts stay the same.")}</p>
            {review && <p className="font-medium">{review.lines[0].customerName}</p>}
            <ul className="divide-y">
              {(review?.lines ?? entry.allocations ?? []).map(line => <li key={line.invoiceId} className="py-2">
                <div className="flex flex-wrap justify-between gap-x-2 font-medium">
                  <span>{line.invoiceNumber}</span><span className="tabular-nums">{money(line.amount, entry, locale)}</span>
                </div>
                <span className="bk-code text-xs">{line.receiptNumber}</span>
                {"paymentDate" in line && typeof line.paymentDate === "string" && <BankDate date={line.paymentDate} payment statementDate={entry.date} />}
              </li>)}
            </ul>
            {unlink && (review ? <p>{correction("reason")} · {reason.trim()}</p> :
              <label className="grid gap-1.5 font-medium">{correction("reason")}
                <Textarea maxLength={500} disabled={busy} value={reason} onChange={e => setReason(e.target.value)} />
              </label>)}
          </> : <ReceiptPicker path={path} entry={entry} selected={selected} toggle={toggle} busy={busy} />}
        </>}
      </div>
      <div className="space-y-3 border-t px-5 py-4">
        {!error && !review && !unlink && <div role="status" className="flex flex-wrap items-center justify-between gap-x-2 text-sm">
          <span>{selected.length} {t("kuitansi", "receipts")} · {t("Sisa", "Left")} {money(left, entry, locale)}</span>
          {!!selected.length && <Button variant="link" className="px-0" disabled={busy} onClick={() => setSelected([])}>
            {t("Pilih ulang", "Reset selection")}</Button>}
        </div>}
        <DialogFooter className="flex-row flex-wrap">
          {error ? <Button onClick={onReload}>{correction("reload")}</Button> : <>
            <Button className="min-h-11" variant="outline" disabled={busy} onClick={() => review ? setReview(null) : close()}>
              {review ? t("Ubah", "Edit") : t("Batal", "Cancel")}
            </Button>
            <Button className="min-h-11" disabled={busy || !isOnline || !valid} onClick={confirm}>
              {review ? unlink ? t("Konfirmasi pelepasan", "Confirm unlink") : t("Konfirmasi tautan", "Confirm link")
                : unlink ? t("Tinjau pelepasan", "Review unlink") : t("Tinjau tautan", "Review link")}
            </Button>
          </>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
