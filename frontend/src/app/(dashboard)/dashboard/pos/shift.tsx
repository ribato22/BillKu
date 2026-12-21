"use client";

import { useEffect, useState } from "react";
import { useLocale } from "next-intl";
import { ArrowRight, ChevronRight, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { useBusinessCurrency } from "@/components/use-business-currency";
import { minor, money, methodLabel, shiftTime, type Sale, type Shift } from "./types";

export function OpenShift({ start, disabled }: { start: (amount: number) => void; disabled: boolean }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [initial, setInitial] = useState("");
  const currency = useBusinessCurrency();
  const amount = currency ? minor(initial || "0", currency.minorUnit) : NaN;
  return <section className="bk-paper mx-auto max-w-md overflow-hidden sm:mt-10">
    <div className="bk-weave space-y-3 bg-primary p-6 text-primary-foreground">
      <Store className="size-6" aria-hidden />
      <h2 className="text-xl font-semibold">{t("Mulai penjualan", "Start selling")}</h2>
    </div>
    <div className="space-y-4 p-6">
      <label className="block space-y-2 text-sm font-medium">
        <span className="flex justify-between gap-2">{t("Uang awal", "Opening cash")} <span aria-hidden>{currency?.code}</span></span>
        <Input inputMode={currency?.minorUnit ? "decimal" : "numeric"} placeholder="0" value={initial}
          maxLength={24} onChange={event => setInitial(event.target.value)} aria-invalid={!!currency && !Number.isFinite(amount)} />
      </label>
      <p className="text-sm text-muted-foreground">{t("Masukkan jumlah uang tunai di laci untuk menghitung selisih saat menutup sif.",
        "Enter the cash in the drawer to check the difference at the end of your shift.")}</p>
      {currency && !Number.isFinite(amount) && <p role="alert" className="text-sm text-destructive">{t("Periksa nominal.", "Check the amount.")}</p>}
      <Button className="w-full" disabled={disabled || !Number.isFinite(amount)} onClick={() => start(amount)}>
        {t("Buka sif", "Open shift")}<ArrowRight aria-hidden />
      </Button>
    </div>
  </section>;
}

export function Breakdown({ shift }: { shift: Shift }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  if (!shift.currencyCode || shift.currencyMinorUnit == null) return <p className="text-sm">
    {t("Mata uang sif lama tidak diketahui. Tutup dan buka sif baru untuk berjualan.", "Legacy shift currency unknown. Start a new shift before selling.")}
  </p>;
  const rows = [
    ...Object.entries(shift.byMethod).filter(([key, amount]) => key === "cash" || BigInt(amount) > 0)
      .map(([key, amount]) => [methodLabel(key, t), money(shift, amount)]),
    [t("Total penjualan", "Total sales"), money(shift, shift.totalSales)],
    ...(shift.voidCount ? [[t("Struk dibatalkan", "Voided receipts"), String(shift.voidCount)]] : []),
    [t("Uang awal", "Opening cash"), money(shift, shift.openingCash)],
    ...(BigInt(shift.refundCash ?? 0) > 0 ? [[t("Refund tunai", "Cash refunded"), "−" + money(shift, shift.refundCash)]] : []),
    [t("Seharusnya di laci", "Expected cash"), money(shift, shift.expectedCash)],
    ...(shift.closingCash != null ? [[t("Uang akhir", "Closing cash"), money(shift, shift.closingCash)]] : []),
    ...(shift.difference != null ? [[t("Selisih", "Difference"), money(shift, shift.difference)]] : []),
  ];
  return <dl className="grid gap-2 text-sm">
    {rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3 last:font-semibold">
      <dt>{label}</dt><dd className="bk-amount text-right">{value}</dd>
    </div>)}
  </dl>;
}

export function CloseShift({ shift, close, cancel, disabled }: {
  shift: Shift; close: (amount?: number) => void; cancel: () => void; disabled: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [amount, setAmount] = useState("");
  const legacy = !shift.currencyCode || shift.currencyMinorUnit == null;
  const value = minor(amount, shift.currencyMinorUnit ?? 0);
  const valid = Number.isSafeInteger(value);
  return <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
    <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto p-5">
      <DialogTitle>{t("Tutup sif", "Close shift")}</DialogTitle>
      <DialogDescription>{shiftTime(shift.openedAt, locale)} · {shift.totalTx} {t("struk", "receipts")}</DialogDescription>
      <Breakdown shift={shift} />
      {!legacy && <>
        <label className="bk-perforation space-y-1 pt-3 text-sm font-medium">{t("Uang akhir", "Closing cash")}
          <Input inputMode={shift.currencyMinorUnit ? "decimal" : "numeric"} value={amount} placeholder={shift.currencyCode ?? ""}
            maxLength={24} aria-invalid={!!amount && !valid} onChange={event => setAmount(event.target.value)} />
        </label>
        <div aria-live="polite" className="flex justify-between gap-3 text-sm">
          <span>{t("Selisih", "Difference")}</span>
          <span className="bk-amount font-semibold">{valid ? money(shift, String(BigInt(value) - BigInt(shift.expectedCash))) : "—"}</span>
        </div>
      </>}
      <Button disabled={disabled || (!legacy && !valid)} onClick={() => close(legacy ? undefined : value)}>
        {t("Konfirmasi tutup sif", "Confirm close shift")}
      </Button>
    </DialogContent>
  </Dialog>;
}

function Tickets({ shiftId, query, view }: { shiftId?: string; query?: string; view: (sale: Sale) => void }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [rows, setRows] = useState<Sale[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const path = query ? "/pos/transactions/search?q=" + encodeURIComponent(query) : "/pos/sessions/" + shiftId + "/transactions";
    const timer = window.setTimeout(() => void authService.fetchWithAuth(path, {
      cache: "no-store", signal: controller.signal,
    }).then(async res => {
      if (!res.ok) throw Error("Unavailable");
      const { data } = await res.json();
      if (!controller.signal.aborted) setRows(data);
    }).catch(() => { if (!controller.signal.aborted) setRows(null); }), query ? 200 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [shiftId, query]);
  if (query && rows && !rows.length) return <p>{t("Nomor struk tidak ditemukan.", "No matching receipts.")}</p>;
  if (!rows) return <p>{rows === null ? t("Gagal memuat struk.", "Failed to load receipts.") : t("Memuat…", "Loading…")}</p>;
  if (!rows.length) return <p>{t("Belum ada struk.", "No receipts yet.")}</p>;
  return <ul className="divide-y divide-dashed">
    {rows.map(sale => <li key={sale.id}>
      <button className="flex w-full items-center gap-2 rounded py-3 text-left hover:bg-secondary" onClick={() => view(sale)}>
        <span className="min-w-0 flex-1">
          <span className="bk-code">{sale.receiptNumber}</span>
          {sale.voidedAt && <span className="block text-xs text-destructive">{t("Dibatalkan", "Voided")}</span>}
          {sale.hasReturns && <span className="block text-xs text-primary">{t("Retur", "Returned")} · {money(sale, sale.refundedTotal ?? 0)}</span>}
          {!sale.voidedAt && sale.correctedAt && <span className="block text-xs text-primary">{t("Dikoreksi", "Corrected")}</span>}
          <span className="block text-xs text-muted-foreground">{methodLabel(sale.paymentMethod, t)} · {shiftTime(sale.createdAt, locale)}</span>
        </span>
        <span className="bk-amount max-w-2/5 font-semibold">{money(sale, sale.total)}</span>
        <ChevronRight aria-hidden className="size-4 shrink-0" />
      </button>
    </li>)}
  </ul>;
}

export function History({ view, cancel }: { view: (sale: Sale) => void; cancel: () => void }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const query = search.trim();
  const [expanded, setExpanded] = useState<string | null>();
  const [history, setHistory] = useState<{ data: Shift[]; pagination: { page: number; totalPages: number } } | null>();
  useEffect(() => {
    const controller = new AbortController();
    authService.fetchWithAuth("/pos/sessions?page=" + page + "&limit=10", {
      cache: "no-store", signal: controller.signal,
    }).then(async res => {
      if (!res.ok) throw Error("Unavailable");
      const result = await res.json();
      if (!controller.signal.aborted) {
        setHistory(result);
        setExpanded(result.data[0]?.id);
      }
    }).catch(() => { if (!controller.signal.aborted) setHistory(null); });
    return () => controller.abort();
  }, [page]);
  return <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
    <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto p-4 text-sm sm:p-6">
      <DialogTitle>{t("Riwayat sif", "Shift history")}</DialogTitle>
      <DialogDescription>{t("Pilih struk untuk melihat atau mencetak ulang.", "Select a receipt to view or reprint.")}</DialogDescription>
      <label className="grid grid-cols-1 gap-1">
        {t("Cari nomor struk", "Search receipt number")}
        <Input type="search" value={search} maxLength={64} onChange={e => setSearch(e.target.value)}
          placeholder={t("Semua sif · RCP-…", "All shifts · RCP-…")} />
      </label>
      {query ? <Tickets key={query} query={query} view={view} /> :
        history === null ? <p role="alert">{t("Gagal memuat riwayat. Buka ulang untuk mencoba lagi.", "Reopen history to try again.")}</p> :
        history?.pagination.page !== page ? <p>{t("Memuat…", "Loading…")}</p> : <>
          {!history.data.length && <p>{t("Belum ada sif.", "No shifts yet.")}</p>}
          {history.data.map(shift => <section key={shift.id} className="min-w-0">
            <button className="flex w-full justify-between gap-2 rounded bg-secondary p-3 text-left"
              aria-expanded={expanded === shift.id} onClick={() => setExpanded(expanded === shift.id ? null : shift.id)}>
              <span>{shiftTime(shift.openedAt, locale)}{!shift.closedAt && t(" · Aktif", " · Active")}</span>
              <span>{shift.totalTx} {t("struk", "receipts")}</span>
            </button>
            {expanded === shift.id && <div className="space-y-3 py-3">
              <Breakdown shift={shift} />
              <Tickets shiftId={shift.id} view={view} />
            </div>}
          </section>)}
          {history.pagination.totalPages > 1 && <div className="flex flex-wrap justify-between gap-1">
            <Button disabled={page <= 1} variant="outline" onClick={() => setPage(page - 1)}>{t("Sebelumnya", "Previous")}</Button>
            <Button disabled={page >= history.pagination.totalPages} variant="outline" onClick={() => setPage(page + 1)}>
              {t("Berikutnya", "Next")}
            </Button>
          </div>}
        </>}
    </DialogContent>
  </Dialog>;
}
