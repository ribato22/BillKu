"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { Wallet } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { attempt, kinds, listMovements, postOrCheck, useDrawerRecovery, type Action, type Attempt, type Movement } from "./drawer-recovery";
import { minor, money, shiftTime, type Shift, type Translate } from "./types";

export { useDrawerRecovery };

type Account = { id: string; account: string; kind: "cash" | "bank"; currencyCode: string };

export function useDrawerAccounts(currency?: string) {
  const [result, setResult] = useState<{ currency: string; rows: Account[] | null }>();
  useEffect(() => {
    if (!currency) return;
    const controller = new AbortController();
    const scope = authService.getCacheScope();
    async function load() {
      const res = await authService.fetchWithAuth("/pos/drawer-accounts?currencyCode=" + encodeURIComponent(currency!), {
        cache: "no-store", signal: controller.signal,
      });
      if (!res.ok) throw Error("Accounts unavailable");
      const rows: Account[] = (await res.json()).data;
      return rows.filter(item => item.currencyCode === currency);
    }
    void load().catch(() => null).then(rows => {
      if (!controller.signal.aborted && authService.getCacheScope() === scope) setResult({ currency, rows });
    });
    return () => controller.abort();
  }, [currency]);
  return result && result.currency === currency ? result.rows : undefined;
}

function title(kind: Movement["kind"], t: Translate) {
  if (kind === "in") return t("Uang masuk", "Cash in");
  if (kind === "out") return t("Uang keluar", "Cash out");
  if (kind === "deposit") return t("Setoran bank", "Bank deposit");
  return t("Biaya operasional", "Operating expense");
}

export function DrawerHistory({ shift, expanded = false }: { shift: Shift; expanded?: boolean }) {
  const [open, setOpen] = useState(expanded);
  const [rows, setRows] = useState<Movement[] | null>();
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void listMovements(shift.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setRows(result.reverse());
    }).catch(() => { if (!controller.signal.aborted) setRows(null); });
    return () => controller.abort();
  }, [open, shift.id, shift.shiftVersion]);
  return <details open={open} onToggle={e => setOpen(e.currentTarget.open)} className="text-sm wrap-anywhere">
    <summary className="cursor-pointer py-2 font-medium">{t("Riwayat uang laci", "Drawer history")}</summary>
    {open && (!rows ? <p>{rows === null ? t("Riwayat gagal dimuat. Tutup dan buka kembali.", "Could not load history. Reopen to retry.") :
      t("Memuat…", "Loading…")}</p> : !rows.length ? <p>{t("Belum ada pergerakan.", "No movements yet.")}</p> :
      <ol className="divide-y divide-dashed">{rows.map(row => <li key={row.id} className="space-y-1 py-3">
        <div className="flex flex-wrap justify-between gap-1 font-medium">
          <span>{title(row.kind, t)}</span>
          <span className="bk-amount">{row.kind === "in" ? "+" : "−"}{money(shift, row.amount)}</span>
        </div>
        <p>{row.counterName && row.counterName + " · "}{row.reason}</p>
        <p className="text-xs text-muted-foreground">{row.actorName} · {shiftTime(row.createdAt, locale)}</p>
      </li>)}</ol>)}
  </details>;
}

function MovementForm({ shift, t, disabled, save }: {
  shift: Shift; t: Translate; disabled: boolean; save: (item: Attempt) => void;
}) {
  const accounts = useDrawerAccounts(shift.currencyCode ?? undefined);
  const [kind, setKind] = useState<Movement["kind"]>("in");
  const [account, setAccount] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Attempt>();
  const digits = shift.currencyMinorUnit!;
  const value = minor(amount, digits);
  const incoming = kind === "in";
  const expense = kind === "expense";
  const other = accounts?.filter(item => item.id !== shift.drawerAccountId &&
    (incoming || item.kind === (kind === "deposit" ? "bank" : "cash")));
  const counter = other?.find(item => item.id === account);
  const accountLabel = incoming ? t("Rekening asal", "From account") : t("Rekening tujuan", "To account");
  const enough = incoming || !Number.isSafeInteger(value) || BigInt(value) <= BigInt(shift.expectedCash);
  const valid = value > 0 && enough && !!reason.trim() && (expense || !!counter);
  function preview() {
    if (!valid) return;
    setReview(attempt.parse({
      sessionId: shift.id, currencyCode: shift.currencyCode, currencyMinorUnit: digits,
      body: { requestId: generateId(), expectedVersion: shift.shiftVersion, kind, amount: value, reason: reason.trim(),
        ...(!expense && { counterAccountId: account }) },
    }));
  }
  if (review) {
    const changed = review.body.expectedVersion !== shift.shiftVersion;
    const after = BigInt(shift.expectedCash) + BigInt(incoming ? value : -value);
    return <div className="space-y-3">
      <div className="bk-paper space-y-2 p-3">
        <p className="flex flex-wrap justify-between gap-2 font-semibold">
          {title(kind, t)} <span className="bk-amount">{incoming ? "+" : "−"}{money(shift, value)}</span>
        </p>
        {counter && <p>{accountLabel} · {counter.account}</p>}
        <p>{review.body.reason}</p>
        {!changed && <p className="bk-perforation flex flex-wrap justify-between gap-1 pt-2 font-medium">
          {t("Saldo setelahnya", "New drawer balance")} <span className="bk-amount">{money(shift, String(after))}</span>
        </p>}
      </div>
      {changed ? <p role="alert">{t("Saldo laci berubah. Kembali untuk meninjau ulang.", "Drawer balance changed. Go back to review again.")}</p> :
        <p>{expense ? t("BillKu juga mencatat pengeluaran ini. Jangan masukkan lagi di Pengeluaran.",
          "This posts an expense. Do not enter it again under Expenses.") :
          t("BillKu mencatat transfer internal. Pastikan uang sudah dipindahkan.",
            "BillKu records an internal transfer. Make sure the money has been moved.")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={disabled} onClick={() => setReview(undefined)}>{t("Kembali", "Back")}</Button>
        <Button className="grow" disabled={disabled || changed} onClick={() => save(review)}>{t("Simpan pergerakan", "Save movement")}</Button>
      </div>
    </div>;
  }
  const select = "min-h-11 w-full min-w-0 truncate rounded-md border bg-card px-2 text-base";
  return <fieldset disabled={disabled} className="min-w-0 space-y-3">
    <label className="grid grid-cols-1 gap-1">{t("Jenis pergerakan", "Movement type")}
      <select className={select} value={kind} onChange={e => { setKind(e.target.value as Movement["kind"]); setAccount(""); }}>
        {kinds.map(key => <option key={key} value={key}>{title(key, t)}</option>)}
      </select>
    </label>
    {!expense && <>
      <label className="grid grid-cols-1 gap-1">{accountLabel}
        <select className={select} value={account} onChange={e => setAccount(e.target.value)}>
          <option value="">{t("Pilih rekening", "Choose account")}</option>
          {other?.map(item => <option key={item.id} value={item.id}>
            {item.kind === "cash" ? t("Kas", "Cash") : "Bank"} · {item.account}
          </option>)}
        </select>
      </label>
      {accounts === null && <p role="alert">{t("Gagal memuat rekening. Buka ulang untuk mencoba lagi.", "Reopen to reload accounts.")}</p>}
      {other?.length === 0 && <p>{t("Belum ada rekening yang sesuai. Pemilik dapat menambah rekening di Saldo awal.",
        "No eligible account. The owner can add one in Opening balances.")}</p>}
    </>}
    <label className="grid gap-1">{t("Nominal", "Amount")}
      <Input inputMode={digits ? "decimal" : "numeric"} maxLength={24} placeholder={shift.currencyCode ?? ""}
        value={amount} onChange={e => setAmount(e.target.value)} aria-invalid={!!amount && (!(value > 0) || !enough)} />
    </label>
    {!enough && <p role="alert" className="text-destructive">{t("Uang di laci tidak cukup.", "Insufficient cash in drawer.")}</p>}
    {!!amount && !(value > 0) && <p role="alert">{t("Masukkan nominal lebih dari nol.", "Enter a positive amount.")}</p>}
    <label className="grid gap-1">{t("Alasan", "Reason")}
      <Input value={reason} maxLength={500} onChange={e => setReason(e.target.value)} required />
    </label>
    <Button className="w-full" disabled={!valid || disabled} onClick={preview}>{t("Tinjau pergerakan", "Review movement")}</Button>
  </fieldset>;
}

export function DrawerControls({ scope, shift, disabled, recovery, refresh }: {
  scope: string; shift: Shift | null | undefined; disabled: boolean; recovery: ReturnType<typeof useDrawerRecovery>; refresh: () => void;
}) {
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const { role } = useAuth();
  const { isOnline } = useSync();
  const canWrite = role === "owner" || role === "supervisor";
  const [open, setOpen] = useState("");
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const held = useRef(false);
  const { key, pending, corrupt } = recovery;
  async function run(item: Attempt, action: Action) {
    if (held.current || !isOnline || ((action === "new" || action === "resume") && !canWrite)) return;
    held.current = true;
    setBusy(true);
    setMissing("");
    setError("");
    setSaved("");
    try {
      const result = await postOrCheck(scope, key, item, action, t);
      if (result.missing) setMissing(item.body.requestId);
      else if (result.error) setError(result.error);
      else if (result.saved) setSaved(item.body.requestId);
      refresh();
    } catch {
      setOpen("");
      setError(t("Hasil belum diketahui. Periksa status sebelum mencoba lagi.",
        "No confirmation. Check the movement before retrying."));
    } finally {
      held.current = false;
      setBusy(false);
    }
  }
  const status = busy ? <p role="status">{t("Memproses…", "Working…")}</p> :
    error ? <p role="alert" className="text-destructive">{error}</p> :
    saved ? <p role="status" className="font-medium text-primary">{t("Pergerakan tersimpan.", "Movement saved.")}</p> : null;
  if (corrupt) return <p role="alert">{t("Referensi uang laci rusak. Periksa riwayat sif.", "Invalid drawer reference. Review shift history.")}</p>;
  if (pending) return <section className="bk-paper space-y-2 p-3 text-sm wrap-anywhere">
    <h2 className="font-medium">{t("Pergerakan laci belum terkonfirmasi", "Drawer movement unconfirmed")}</h2>
    <p>{title(pending.body.kind, t)} · {money(pending, pending.body.amount)} · {pending.body.reason}</p>
    {status}
    <Button disabled={busy || !isOnline} onClick={() => run(pending, "check")}>{t("Periksa pergerakan", "Check movement")}</Button>
    {missing === pending.body.requestId && <>
      <p>{t("Pergerakan belum ditemukan. Periksa uang laci sebelum mengirim ulang.", "Movement not found. Check the drawer before retrying.")}</p>
      {canWrite && <Button variant="outline" disabled={busy || !isOnline} onClick={() => run(pending, "resume")}>
        {t("Simpan ulang", "Retry movement")}
      </Button>}
      <Button variant="ghost" disabled={busy || !isOnline} onClick={() => run(pending, "discard")}>
        {t("Batalkan percobaan", "Discard attempt")}
      </Button>
    </>}
  </section>;
  if (!shift?.drawerAccountId || !shift.currencyCode || shift.currencyMinorUnit == null) return status;
  const heading = canWrite ? t("Kelola uang laci", "Manage drawer") : t("Lihat uang laci", "View drawer");
  if (shift.id !== open) return <div className="flex flex-wrap items-center gap-2 text-sm">
    <Button variant="outline" disabled={busy || disabled} onClick={() => { setOpen(shift.id); setError(""); setSaved(""); }}>
      <Wallet aria-hidden />{heading}
    </Button>
    {status}
  </div>;
  return <Dialog open onOpenChange={visible => { if (!visible && !busy) { setOpen(""); setError(""); setSaved(""); } }}>
    <DialogContent showCloseButton={!busy} className="max-h-[92dvh] grid-cols-1 overflow-y-auto p-4 text-sm wrap-anywhere sm:p-6 print:hidden">
      <div className="space-y-1 pr-8">
        <DialogTitle>{heading}</DialogTitle>
        <DialogDescription>{t("Di laci", "In drawer")} · <strong className="bk-amount">{money(shift, shift.expectedCash)}</strong></DialogDescription>
      </div>
      {status}
      {canWrite && <MovementForm key={saved} shift={shift} t={t} disabled={disabled || busy} save={item => run(item, "new")} />}
      <DrawerHistory shift={shift} expanded />
    </DialogContent>
  </Dialog>;
}
