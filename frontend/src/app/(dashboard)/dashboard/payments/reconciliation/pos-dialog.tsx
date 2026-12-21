"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { toMinorUnits, type MinorAmount } from "@/lib/money";
import { methodLabel } from "../../pos/types";
import { BankDate, base, money, pageSize, Pagination, type BankEntry } from "./reconciliation";

type Receipt = { id: string; receiptNumber: string; date: string; paymentMethod: string; amount: MinorAmount };
type Review = { receipts: Receipt[]; gross: MinorAmount; fee: MinorAmount; net: MinorAmount; reviewVersion: string; closed?: boolean };
const batchLimit = 500;
type Choice = { selected: Receipt[]; toggle: (item: Receipt) => void; batch: boolean; replace: (items: Receipt[]) => void };

function feeInput(amount: bigint, digits: number) {
  const padded = amount.toString().padStart(digits + 1, "0");
  return digits ? padded.slice(0, -digits) + "." + padded.slice(-digits) : padded;
}

function ReceiptLine({ item, entry, choice }: { item: Receipt; entry: BankEntry; choice?: Choice }) {
  const locale = useLocale();
  const checked = choice?.selected.some(r => r.id === item.id);
  const disabled = !checked && choice?.selected.length === (choice?.batch ? batchLimit : 20);
  const label = <span className="min-w-0 flex-1 space-y-1 wrap-anywhere">
    <span className="flex flex-wrap justify-between gap-x-3 font-semibold">
      <span className="bk-code">{item.receiptNumber}</span>
      <span className="bk-amount">{money(item.amount, entry, locale)}</span>
    </span>
    <span className="block text-xs text-muted-foreground">
      {methodLabel(item.paymentMethod, (id, en) => locale === "id" ? id : en)}
      <BankDate date={item.date} statementDate={entry.date} />
    </span>
  </span>;
  if (!choice) return <li className="flex py-3">{label}</li>;
  return <li><label className={"flex items-center gap-3 py-3 " + (disabled ? "opacity-60" : "cursor-pointer")}>
    <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={checked}
      disabled={disabled} onChange={() => choice.toggle(item)} />
    {label}
  </label></li>;
}

function Candidates({ path, entry, choice }: { path: string; entry: BankEntry; choice: Choice }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ url: string; receipts: Receipt[]; total: number } | null>();
  const min = new Date(Date.parse(entry.date) - 31 * 86400000).toISOString().slice(0, 10);
  const [from, setFrom] = useState(min);
  const [to, setTo] = useState(entry.date);
  const { batch, replace } = choice;
  const invalid = batch && (!from || !to || from > to || from < min || to > entry.date);
  const url = path + "/pos-candidates?" + new URLSearchParams({
    q: query.trim(), page: batch ? "1" : String(page), pageSize: String(batch ? batchLimit : pageSize),
    ...(batch && { qrisFrom: from, qrisTo: to }),
  });
  function reset() {
    setPage(1);
    if (batch) replace([]);
  }
  useEffect(() => {
    const controller = new AbortController();
    if (invalid) return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await authService.fetchWithAuth(url, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw Error();
        const { data } = await res.json();
        if (!Array.isArray(data?.receipts)) throw Error();
        if (!controller.signal.aborted) setResult({ url, receipts: data.receipts, total: data.total });
      } catch {
        if (!controller.signal.aborted) setResult(null);
      }
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [url, revision, invalid]);
  const search = t("Cari nomor struk", "Search receipt number");
  return <>
    {batch ? <>
      <p className="text-muted-foreground">{t("Pilih hingga 500 struk QRIS dari 31 hari sebelum pencairan sampai hari pencairan (WIB).",
        "Select up to 500 QRIS receipts from 31 days before the deposit through the deposit day (Jakarta time).")}</p>
      <div className="grid gap-2 min-[400px]:grid-cols-2">
        <label className="min-w-0">{t("Dari tanggal", "From date")}
          <Input type="date" min={min} max={entry.date} value={from} onChange={e => { setFrom(e.target.value); reset(); }} />
        </label>
        <label className="min-w-0">{t("Sampai tanggal", "Through date")}
          <Input type="date" min={min} max={entry.date} value={to} onChange={e => { setTo(e.target.value); reset(); }} />
        </label>
      </div>
      {invalid && <p role="alert">{t("Periksa rentang tanggal QRIS.", "Check the QRIS date range.")}</p>}
    </> : <p>{t("Pilih 1–20 struk nontunai dengan selisih maksimal 3 hari kalender WIB dari mutasi.",
      "Select 1–20 noncash receipts within three Jakarta calendar days of the deposit.")}</p>}
    {choice.selected.length > 0 && <details className="rounded border px-3">
      <summary className="cursor-pointer py-3 font-medium">
        {t("Struk terpilih", "Selected receipts")} ({choice.selected.length})
      </summary>
      <ul className="divide-y divide-dashed">
        {choice.selected.map(item => <li className="flex flex-wrap items-center justify-between gap-1" key={item.id}>
          <span className="bk-code text-xs">{item.receiptNumber}</span>
          <Button variant="link" className="px-0" aria-label={t("Keluarkan ", "Remove ") + item.receiptNumber}
            onClick={() => choice.toggle(item)}>{t("Keluarkan", "Remove")}</Button>
        </li>)}
      </ul>
    </details>}
    <Input type="search" aria-label={search} placeholder={search} value={query} maxLength={80}
      onChange={event => { setQuery(event.target.value); reset(); }} />
    {invalid ? null : result === null ? <Button variant="outline" onClick={() => setRevision(v => v + 1)}>
      {t("Muat ulang struk", "Reload receipts")}
    </Button> : result?.url !== url ? <p role="status">{t("Memuat struk…", "Loading receipts…")}</p> :
      <>
        {batch && result.total > batchLimit ? <p role="status">
          {t("Ada ", "Found ")}{result.total}{t(" struk. Persempit tanggal atau nomor struk untuk memilih hingga 500.", " receipts. Narrow the dates or receipt number to select up to 500.")}
        </p> : <>
        {batch && result.total > 0 && <Button type="button" variant="outline" className="w-full"
          onClick={() => replace(choice.selected.length === result.total ? [] : result.receipts)}>
          {choice.selected.length === result.total ? t("Hapus pilihan", "Clear selection") :
            t("Pilih semua " + result.total + " struk", "Select all " + result.total + " receipts")}
        </Button>}
        <Pagination total={result.total} page={page} onPage={setPage} />
        {result.receipts.length ? <ul className="divide-y divide-dashed">
          {(batch ? result.receipts.slice((page - 1) * pageSize, page * pageSize) : result.receipts).map(item => <ReceiptLine key={item.id} entry={entry} item={item} choice={choice} />)}
        </ul> : <p role="status">{query.trim() ? t("Nomor struk tidak ditemukan.", "No matching receipts.") :
          t("Tidak ada struk yang sesuai. Periksa rekening bank terdaftar, tanggal aktif, dan mata uang.",
            "No eligible receipts. Check the registered bank account, opening date and currency.")}</p>}
        </>}
      </>}
  </>;
}

export default function PosDialog({ entry, onClose, onReload, onSaved }: {
  entry: BankEntry; onClose: () => void; onReload: () => void; onSaved: () => void;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const bank = useTranslations("bankReconciliation");
  const correction = useTranslations("bankCorrection");
  const records = useTranslations("bankRecords");
  const { isOnline } = useSync();
  const [batch, setBatch] = useState(false);
  const limit = batch ? batchLimit : 20;
  const [selected, setSelected] = useState<Receipt[]>([]);
  const [feeText, setFeeText] = useState("");
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<string | null>(null);
  const running = useRef(false);
  const path = base + "/" + encodeURIComponent(entry.id);
  const unlink = entry.recordKind === "pos";
  const heading = useRef<HTMLHeadingElement>(null);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!unlink) return;
    const controller = new AbortController();
    authService.fetchWithAuth(path + "/pos", { cache: "no-store", signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw Error();
        const { data } = await res.json();
        if (!data?.reviewVersion || !data.receipts?.length) throw Error();
        if (!controller.signal.aborted) setReview(data);
      }).catch(() => { if (!controller.signal.aborted) setError(records("changed")); });
    return () => controller.abort();
  }, [path, unlink, records]);

  function resetScroll() {
    viewport.current?.scrollTo(0, 0);
    heading.current?.focus();
  }

  function toggle(item: Receipt) {
    if (batch) setFeeText("");
    setSelected(items => items.some(row => row.id === item.id) ? items.filter(row => row.id !== item.id) :
      items.length < limit ? [...items, item] : items);
  }

  // Candidate amounts are exactly converted by the server to statement precision.
  const gross = selected.reduce((sum, item) => sum + BigInt(item.amount), BigInt(0));
  const withheld = gross - BigInt(entry.amount);
  const fee = toMinorUnits(feeText.trim().replace(",", ".") || "0", entry.currencyMinorUnit);
  const difference = Number.isSafeInteger(fee) ? gross - BigInt(fee) - BigInt(entry.amount) : null;
  const valid = unlink ? !!review && !review.closed && !!reason.trim() : !!selected.length && difference === BigInt(0);
  const fmt = (value: MinorAmount) => money(value, entry, locale);

  async function confirm() {
    if (running.current || !valid || !isOnline || !navigator.onLine) return;
    running.current = true;
    setBusy(true);
    // If the reply gets lost, retry the exact approved request, including its ID.
    const body = retry ?? JSON.stringify({
      expectedVersion: entry.version,
      ...(unlink ? { reason: reason.trim() } : { transactionIds: selected.map(item => item.id), fee, ...(batch && { qrisBatch: true }) }),
      ...(review && { reviewVersion: review.reviewVersion, requestId: generateId() }),
    });
    try {
      const res = await authService.fetchWithAuth(path + "/pos" + (unlink ? "/unlink" : review ? "" : "/preview"), {
        method: "POST", body, signal: AbortSignal.timeout(30000),
      });
      if (res.status === 403) setError(correction("denied"));
      else if ([400, 404, 409, 422].includes(res.status)) setError(records("changed"));
      else {
        if (!res.ok) throw Error();
        const { data } = await res.json();
        if (review) {
          if (data?.id !== entry.id || (unlink ? data.recordKind || data.status !== "unmatched" : data.recordKind !== "pos")) throw Error();
          onSaved();
          return;
        }
        if (!data?.reviewVersion || !Array.isArray(data.receipts) ||
          data.receipts.length !== selected.length || !selected.every(item =>
            data.receipts.some((line: Receipt) => line.id === item.id && String(line.amount) === String(item.amount))) ||
          String(data.gross) !== String(gross) || String(data.fee) !== String(fee) || String(data.net) !== String(entry.amount)) {
          setError(records("changed"));
        } else setReview(data);
      }
    } catch {
      if (review) setRetry(body);
      else setError(bank("loadError"));
    } finally {
      resetScroll();
      running.current = false;
      setBusy(false);
    }
  }
  const close = error || retry ? onReload : onClose;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent showCloseButton={false} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus(); }}>
      <div className="space-y-1 border-b px-4 py-3">
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
          {unlink ? t("Lepas pencairan", "Unlink settlement") : t("Pencairan kasir", "POS settlement")}
        </DialogTitle>
        <DialogDescription className="wrap-anywhere">{bank("transactionContext", {
          amount: fmt(entry.amount), account: entry.account, reference: entry.reference,
        })}</DialogDescription>
      </div>
      <div ref={viewport} className="min-h-0 space-y-3 overflow-y-auto px-4 py-3 text-sm wrap-anywhere">
        {error ? <p role="alert" className="text-destructive">{error}</p> :
          review ? <>
            {retry && <p role="alert" className="rounded-md border border-amber-500 p-3">
              {t("Hasil belum terkonfirmasi. Kirim ulang permintaan yang sama atau periksa mutasi.",
                "Confirmation unavailable. Retry the same request or check the statement.")}
            </p>}
            <BankDate date={entry.date} />
            <dl className="bk-paper space-y-2 p-3">
              <div className="flex justify-between gap-2"><dt>{t("Total struk", "Gross sales")}</dt><dd className="bk-amount">{fmt(review.gross)}</dd></div>
              <div className="flex justify-between gap-2"><dt>{t("Biaya pencairan", "Settlement fee")}</dt><dd className="bk-amount">{fmt(review.fee)}</dd></div>
              <div className="bk-total flex justify-between gap-2 pt-2"><dt>{t("Masuk bank", "Net deposit")}</dt><dd className="bk-amount">{fmt(review.net)}</dd></div>
            </dl>
            {batch && !unlink && BigInt(review.fee) > 0 && <p className="rounded-md border p-3">
              {t("Cocokkan biaya dengan rincian penyedia QRIS. Pisahkan refund dan potongan lain dari biaya pencairan.",
                "Verify the fee against the QRIS provider’s statement. Exclude refunds and other deductions.")}
            </p>}
            <p>{t("Penjualan, stok dan HPP tetap.", "Sales, stock and cost of goods sold stay unchanged.")}{" "}
              {BigInt(review.fee) > 0 && (unlink ? t("Pengeluaran biaya pencairan akan dibatalkan.", "The fee expense will be reversed.") :
                t("Biaya pencairan dicatat sekali sebagai pengeluaran.", "The fee will be recorded once as an expense."))}
            </p>
            {unlink && (review.closed ? <p role="status">{t("Periode sudah dikunci. Tautan tidak dapat dilepas.",
              "The period is closed. This settlement cannot be unlinked.")}</p> :
              <label className="grid gap-1.5 font-medium">{t("Alasan pelepasan", "Reason for unlinking")}
                <Textarea maxLength={500} value={reason} disabled={busy || !!retry} onChange={event => setReason(event.target.value)} />
              </label>)}
            <p className="font-semibold">{review.receipts.length} {t("struk", "receipts")}</p>
            <ul className="divide-y divide-dashed">
              {review.receipts.map(item => <ReceiptLine key={item.id} entry={entry} item={item} />)}
            </ul>
          </> : unlink ? <p role="status">{bank("loading")}</p> :
            <fieldset disabled={busy} className="min-w-0 space-y-3">
              <BankDate date={entry.date} />
              <label className="grid gap-1.5 font-medium">{t("Biaya pencairan", "Settlement fee")}
                <Input inputMode={entry.currencyMinorUnit ? "decimal" : "numeric"} maxLength={24} value={feeText}
                  onChange={event => setFeeText(event.target.value)} aria-invalid={difference === null} placeholder="0" />
              </label>
              {difference === null && <p role="alert" className="text-destructive">{t("Periksa biaya pencairan.", "Check the settlement fee.")}</p>}
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-secondary p-1">
                {[false, true].map(mode => <Button key={String(mode)} type="button"
                  variant={mode === batch ? "default" : "ghost"} aria-pressed={mode === batch}
                  onClick={() => { if (mode !== batch) { setBatch(mode); setSelected([]); setFeeText(""); } }}>
                  {mode ? t("QRIS massal", "Bulk QRIS") : t("Reguler", "Standard")}
                </Button>)}
              </div>
              <Candidates key={String(batch)} path={path} entry={entry} choice={{ selected, toggle, batch,
                replace: rows => { setSelected(rows); setFeeText(""); } }} />
            </fieldset>}
      </div>
      <div className="space-y-2 border-t p-3">
        {!unlink && !review && !error && <div role="status" className="space-y-1 text-sm">
          <div className="flex flex-wrap justify-between gap-1">
            <span>{selected.length}/{limit} {t("struk", "receipts")}</span>
            <span className="bk-amount font-medium">{fmt(String(gross))}</span>
          </div>
          <div className="flex flex-wrap justify-between gap-1">
            <span>{t("Selisih setelah biaya", "Difference after fee")}</span>
            <span className="bk-amount font-medium">{difference === null ? "—" : fmt(String(difference))}</span>
          </div>
          {batch && withheld > BigInt(0) && withheld <= BigInt(Number.MAX_SAFE_INTEGER) && fee === 0 &&
            <Button className="h-auto w-full whitespace-normal" type="button" variant="outline" disabled={busy}
              onClick={() => setFeeText(feeInput(withheld, entry.currencyMinorUnit))}>
              {t("Gunakan selisih sebagai biaya", "Use difference as fee")}
            </Button>}
        </div>}
        <div className="flex flex-wrap justify-end gap-2">
          {error ? <Button onClick={onReload}>{correction("reload")}</Button> : <>
            <Button variant="outline" disabled={busy} onClick={() => {
              if (review && !unlink && !retry) { setReview(null); resetScroll(); }
              else close();
            }}>
              {retry ? t("Periksa mutasi", "Check statement") : review && !unlink ? t("Ubah", "Edit") : t("Batal", "Cancel")}
            </Button>
            <Button disabled={busy || !isOnline || !valid} onClick={confirm} className="max-w-full whitespace-normal">
              {retry ? t("Kirim ulang", "Retry") : unlink ? t("Konfirmasi pelepasan", "Confirm unlink") :
                review ? t("Konfirmasi pencairan", "Confirm settlement") : t("Tinjau pencairan", "Review settlement")}
            </Button>
          </>}
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
