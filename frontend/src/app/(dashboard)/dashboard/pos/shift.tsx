"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { ChevronRight, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { useBusinessCurrency } from "@/components/use-business-currency";
import { DrawerHistory, useDrawerAccounts } from "./drawer";
import { IntershiftEntries, OpeningHandover, ShiftReview, type StartShift } from "./shift-handover";
import { minor, money, methodLabel, shiftTime, type Sale, type Shift } from "./types";

export function OpenShift({ start, disabled, revision = 0 }: { start: StartShift; disabled: boolean; revision?: number }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [initial, setInitial] = useState("");
  const currency = useBusinessCurrency();
  const [drawer, setDrawer] = useState("");
  const accounts = useDrawerAccounts(currency?.code);
  const drawers = accounts?.filter(item => item.kind === "cash");
  const selected = drawers?.find(item => item.id === drawer);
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
      <p className="text-sm text-muted-foreground">{t("Hitung uang tunai di laci. Masukkan 0 jika laci kosong.",
        "Count the cash in the drawer. Enter 0 if the drawer is empty.")}</p>
      {!!drawers?.length && <div className="space-y-2 text-sm">
        <label className="grid min-w-0 grid-cols-1 gap-1 font-medium">{t("Akun kas laci", "Drawer cash account")}
          <select className="min-h-11 w-full min-w-0 truncate rounded-md border bg-card px-3 text-base font-normal"
            value={drawer} onChange={e => setDrawer(e.target.value)} disabled={disabled}>
            <option value="">{t("Tanpa akun laci", "No linked account")}</option>
            {drawers.map(item => <option key={item.id} value={item.id}>{item.account}</option>)}
          </select>
        </label>
        <p className="text-muted-foreground">{t("Hubungkan akun untuk mencatat uang masuk, keluar, setoran, dan biaya. Uang awal hanya untuk menghitung selisih.",
          "Link an account for cash in, payouts, deposits and expenses. Opening cash only counts towards the drawer difference.")}</p>
      </div>}
      {accounts === null && <p role="alert" className="text-sm">{t("Daftar akun gagal dimuat. Muat ulang untuk menghubungkan akun laci.",
        "Could not load accounts. Reload to link the drawer.")}</p>}
      {drawers?.length === 0 && <p className="text-sm text-muted-foreground">{t("Untuk mencatat pergerakan laci, pemilik perlu menambah akun kas di Saldo awal.",
        "To record drawer movements, the owner needs to add a cash account in Opening balances.")}</p>}
      {currency && !Number.isFinite(amount) && <p role="alert" className="text-sm text-destructive">{t("Periksa nominal.", "Check the amount.")}</p>}
      <OpeningHandover key={selected?.id ?? ""} start={start} drawer={selected?.id} revision={revision}
        amount={amount} currency={currency} disabled={disabled || (!!drawer && !selected) || (!!drawer && !initial.trim())} />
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
    ...(BigInt(shift.refundCash ?? 0) > 0 ? [[t("Refund tunai", "Cash refunded"), "−" + money(shift, shift.refundCash)]] : []),
    ...(BigInt(shift.cashIn ?? 0) > 0 ? [[t("Uang masuk", "Cash in"), "+" + money(shift, shift.cashIn)]] : []),
    ...(BigInt(shift.cashOut ?? 0) > 0 ? [[t("Uang keluar", "Cash out"), "−" + money(shift, shift.cashOut)]] : []),
    ...(BigInt(shift.cashDeposit ?? 0) > 0 ? [[t("Setoran bank", "Bank deposits"), "−" + money(shift, shift.cashDeposit)]] : []),
    ...(BigInt(shift.cashExpense ?? 0) > 0 ? [[t("Biaya operasional", "Operating expenses"), "−" + money(shift, shift.cashExpense)]] : []),
    [t("Seharusnya di laci", "Expected cash"), money(shift, shift.expectedCash)],
    ...(shift.closingCash != null ? [[t("Uang akhir", "Closing cash"), money(shift, shift.closingCash)]] : []),
    ...(shift.difference != null ? [[t("Selisih", "Difference"), money(shift, shift.difference)]] : []),
  ];
  return <dl className="grid grid-cols-1 gap-2 text-sm wrap-anywhere">
    {shift.previousCash != null && <div className="grid grid-cols-2 gap-x-3">
      <dt>{shift.openingCount ? <>
        {t("Hitungan kas fisik terakhir", "Last physical cash count")}
        <time className="block text-xs text-muted-foreground" dateTime={shift.openingCount.countedAt}>
          {shiftTime(shift.openingCount.countedAt, locale)}
        </time>
      </> : t("Uang akhir sif sebelumnya", "Previous closing cash")}</dt>
      <dd className="bk-amount text-right">{money(shift, shift.previousCash)}</dd>
      {!!shift.handoverEntries?.length && shift.expectedOpeningCash != null && <dd className="col-span-2 mt-2">
        <IntershiftEntries sinceCount={!!shift.openingCount} entries={shift.handoverEntries} expected={shift.expectedOpeningCash}
          code={shift.currencyCode} digits={shift.currencyMinorUnit} />
      </dd>}
    </div>}
    <div className="flex justify-between gap-3">
      <dt>{t("Uang awal", "Opening cash")}</dt>
      <dd className="bk-amount text-right">{money(shift, shift.openingCash)}</dd>
    </div>
    {shift.openingDifference != null && <div className="flex justify-between gap-3">
      <dt>{t("Selisih awal", "Opening difference")}</dt>
      <dd className="bk-amount text-right">{money(shift, shift.openingDifference)}</dd>
    </div>}
    {rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3 last:font-semibold">
      <dt>{label}</dt><dd className="bk-amount text-right">{value}</dd>
    </div>)}
    {shift.openingReason && <div>
      <dt className="text-muted-foreground">{t("Alasan selisih awal", "Reason for opening difference")}</dt>
      <dd>{shift.openingReason}</dd>
    </div>}
    {shift.closingReason && <div>
      <dt className="text-muted-foreground">{t("Alasan selisih akhir", "Reason for closing difference")}</dt>
      <dd>{shift.closingReason}</dd>
    </div>}
  </dl>;
}

export function CloseShift({ shift, close, cancel, disabled, staff = false }: {
  shift: Shift; close: (amount?: number, closingReason?: string) => void; cancel: () => void; disabled: boolean; staff?: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const legacy = !shift.currencyCode || shift.currencyMinorUnit == null;
  const value = minor(amount, shift.currencyMinorUnit ?? 0);
  const valid = Number.isSafeInteger(value);
  const diff = valid && !legacy ? BigInt(value) - BigInt(shift.expectedCash) : null;
  const mismatch = diff != null && diff !== BigInt(0);
  return <Dialog open onOpenChange={open => { if (!open && !(staff && disabled)) cancel(); }}>
    <DialogContent showCloseButton={!staff || !disabled} className="max-h-[90dvh] grid-cols-1 overflow-y-auto p-5 wrap-anywhere">
      <DialogTitle>{staff ? t("Tutup sif staf", "Close staff shift") : t("Tutup sif", "Close shift")}</DialogTitle>
      <DialogDescription>{staff && shift.cashierName + " · "}{shiftTime(shift.openedAt, locale)} · {shift.totalTx} {t("struk", "receipts")}</DialogDescription>
      {staff && <p className="text-sm">{t("Pastikan staf sudah berhenti berjualan. Hitung uang di laci staf sebelum menutup sif ini.",
        "Make sure this cashier has stopped selling. Count their drawer before closing this shift.")}</p>}
      <Breakdown shift={shift} />
      {shift.drawerAccountId && <DrawerHistory shift={shift} readOnly />}
      {!legacy && <>
        <label className="bk-perforation space-y-1 pt-3 text-sm font-medium">{t("Uang akhir", "Closing cash")}
          <Input inputMode={shift.currencyMinorUnit ? "decimal" : "numeric"} value={amount} placeholder={shift.currencyCode ?? ""}
            maxLength={24} aria-invalid={!!amount && !valid} onChange={event => setAmount(event.target.value)} />
        </label>
        <div aria-live="polite" className="flex justify-between gap-3 text-sm">
          <span>{t("Selisih", "Difference")}</span>
          <span className="bk-amount font-semibold">{diff != null ? money(shift, String(diff)) : "—"}</span>
        </div>
        {mismatch && <label className="grid gap-1 text-sm font-medium">{t("Alasan selisih akhir", "Reason for closing difference")}
          <Input required maxLength={500} value={reason} disabled={disabled} onChange={e => setReason(e.target.value)} />
        </label>}
      </>}
      <Button disabled={disabled || (!legacy && !valid) || (mismatch && !reason.trim())}
        onClick={() => close(legacy ? undefined : value, mismatch ? reason.trim() : undefined)}>
        {staff ? t("Konfirmasi tutup sif staf", "Confirm close staff shift") : t("Konfirmasi tutup sif", "Confirm close shift")}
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
  const { role, user, business } = useAuth();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const query = search.trim();
  const [expanded, setExpanded] = useState<string | null>();
  const [refresh, setRefresh] = useState<{ id: string }>();
  const [history, setHistory] = useState<{ data: Shift[]; pagination: { page: number; totalPages: number } } | null>();
  const [closing, setClosing] = useState<Shift>();
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState("");
  const [failed, setFailed] = useState(false);
  const writing = useRef(false);
  const other = (shift: Shift) => role === "owner" && !!user && !!shift.cashierId && user.id !== shift.cashierId;
  function updateShift(updated: Shift) {
    setHistory(current => current && { ...current, data: current.data.map(row => row.id === updated.id ? updated : row) });
  }
  async function closeStaff(cash?: number, closingReason?: string) {
    if (!closing || !other(closing) || writing.current || authService.getCacheScope() !== business?.id) return;
    writing.current = true;
    setBusy(true);
    try {
      const response = await authService.fetchWithAuth("/pos/sessions/" + closing.id + "/close", {
        method: "POST", signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ closingCash: cash, closingReason, expectedTotalTx: closing.totalTx, expectedVersion: closing.shiftVersion }),
      });
      if (!response.ok) throw Error("Unconfirmed");
      const updated: Shift = (await response.json()).data;
      if (updated?.id !== closing.id || !updated.closedAt) throw Error("Unconfirmed");
      updateShift(updated);
      setClosed(updated.id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setClosing(undefined);
      writing.current = false;
    }
  }
  useEffect(() => {
    let current: AbortController;
    function load(event?: Event) {
      const updatedId = (event as CustomEvent<string> | undefined)?.detail ?? refresh?.id;
      current?.abort();
      current = new AbortController();
      const { signal } = current;
      authService.fetchWithAuth("/pos/sessions?page=" + page + "&limit=10", {
        cache: "no-store", signal,
      }).then(async res => {
        if (!res.ok) throw Error("Unavailable");
        const result = await res.json();
        if (!signal.aborted) {
          setHistory(result);
          setExpanded(result.data.find((row: Shift) => row.id === updatedId)?.id ?? result.data[0]?.id);
        }
      }).catch(() => { if (!signal.aborted) setHistory(null); });
    }
    load();
    window.addEventListener("billku:drawer-updated", load);
    return () => {
      current.abort();
      window.removeEventListener("billku:drawer-updated", load);
    };
  }, [page, refresh]);
  if (closing && other(closing)) return <CloseShift shift={closing} staff disabled={busy} close={closeStaff}
    cancel={() => setClosing(undefined)} />;
  return <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
    <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto p-4 text-sm wrap-anywhere sm:p-6">
      <DialogTitle>{t("Riwayat sif", "Shift history")}</DialogTitle>
      <DialogDescription>{t("Pilih struk untuk melihat atau mencetak ulang.", "Select a receipt to view or reprint.")}</DialogDescription>
      {failed && <p role="alert" className="text-destructive">{t("Status sif staf belum terkonfirmasi. Buka ulang riwayat sebelum mencoba lagi.",
        "Staff shift not confirmed. Reopen history before trying again.")}</p>}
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
              <span className="min-w-0 text-left">{shiftTime(shift.openedAt, locale)}{!shift.closedAt && t(" · Aktif", " · Active")}
                {other(shift) && <span className="block text-xs">{shift.cashierName}</span>}
                {role === "owner" && shift.needsReview && <span className="block text-xs font-semibold">
                  {t("Periksa selisih", "Check difference")}
                </span>}
              </span>
              <span>{shift.totalTx} {t("struk", "receipts")}</span>
            </button>
            {expanded === shift.id && <div className="space-y-3 py-3">
              {closed === shift.id && <p role="status" className="font-medium text-primary">{t("Sif staf ditutup.", "Staff shift closed.")}</p>}
              <Breakdown shift={shift} />
              {shift.drawerAccountId && <DrawerHistory shift={shift} />}
              {role === "owner" && shift.closedAt && <ShiftReview key={shift.shiftVersion} shift={shift}
                onSaved={updateShift} reload={() => setRefresh({ id: shift.id })} />}
              {!shift.closedAt && other(shift) && <Button variant="outline" disabled={failed} onClick={() => setClosing(shift)}>
                {t("Tutup sif staf", "Close staff shift")}
              </Button>}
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
