"use client";

import { useRef, useState } from "react";
import { useLocale } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { changeAttempt, changePath, drawerRejection, postOrCheck, type ChangePreview, type CounterBalances, type Movement, type MovementTerms } from "./drawer-recovery";
import { minor, money, shiftTime, type Shift, type Translate } from "./types";

function terms(shift: Shift, item: MovementTerms) {
  return [money(shift, item.amount), item.counterName, item.description].filter(Boolean).join(" · ");
}

export function CashBalances({ balances, shift, t }: { balances?: CounterBalances; shift: Shift; t: Translate }) {
  return balances?.map(account => <div className="bk-perforation space-y-1 pt-2" key={account.id}>
    <p className="font-medium">{t("Saldo kas", "Cash balance")} · {account.account}</p>
    <p className="flex flex-wrap items-center gap-1">
      <span className="bk-amount">{money(shift, account.before)}</span> → <span className="bk-amount">{money(shift, account.after)}</span>
    </p>
  </div>);
}

export function ChangeHistory({ shift, row, t }: { shift: Shift; row: Movement; t: Translate }) {
  const locale = useLocale();
  if (!row.history?.length) return null;
  return <details className="text-sm">
    <summary className="cursor-pointer py-2">{t("Riwayat perubahan", "Change history")} ({row.history.length})</summary>
    {row.history.map(item => <div key={item.requestId} className="space-y-1 border-l-2 py-2 pl-3">
      <p className="font-medium">{item.after ? t("Koreksi", "Correction") : t("Pembatalan", "Cancellation")}
        {" · "}{shiftTime(item.at, locale)}</p>
      <p className="text-xs text-muted-foreground">{item.actorName}</p>
      <p>{item.reason}</p>
      <p className="text-muted-foreground">{t("Semula", "Before")} · {terms(shift, item.before)}</p>
      {item.after && <p>{t("Menjadi", "After")} · {terms(shift, item.after)}</p>}
    </div>)}
  </details>;
}

export type Edit = { row: Movement; action: "correct" | "cancel" };

export function DrawerChange({ edit, heading, scope, changeKey, accounts, shift, t, close }: {
  edit: Edit; heading: string; scope: string; changeKey: string; shift: Shift; t: Translate;
  accounts: { account: string; id: string; kind: string }[] | null | undefined;
  close: (notice?: string) => void;
}) {
  const locale = useLocale();
  const { isOnline } = useSync();
  const { row, action } = edit;
  const cancelling = action === "cancel";
  const expense = row.kind === "expense";
  const digits = shift.currencyMinorUnit!;
  const [amount, setAmount] = useState(() => {
    const text = String(row.amount).padStart(digits + 1, "0");
    return digits ? text.slice(0, -digits) + "." + text.slice(-digits) : text;
  });
  const [account, setAccount] = useState(row.counterAccountId ?? "");
  const [description, setDescription] = useState(row.reason);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<ChangePreview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const held = useRef(false);
  const value = minor(amount, digits);
  const valid = cancelling || (value > 0 && !!description.trim() &&
    (expense || !!accounts?.some(item => item.id === account)) &&
    (String(value) !== String(row.amount) || description.trim() !== row.reason || account !== (row.counterAccountId ?? "")));
  const body = { action, revision: row.revision, ...(!cancelling && {
    amount: value, description: description.trim(), ...(!expense && { counterAccountId: account }),
  }) };

  async function submit() {
    if (held.current || !isOnline || !valid || (review && !reason.trim()) ||
        authService.getCacheScope() !== scope.split(":")[0]) return;
    held.current = true;
    setBusy(true);
    setError("");
    try {
      if (!review) {
        const res = await authService.fetchWithAuth(changePath(shift.id, row.id) + "/preview", {
          method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
        });
        const result = await res.json();
        if (!res.ok) {
          setError(drawerRejection(result, shift, t));
          return;
        }
        if (result.data?.id !== row.id || result.data.action !== action ||
            !/^[a-f0-9]{64}$/.test(result.data.reviewVersion)) throw Error("Invalid preview");
        setReview(result.data);
        return;
      }
      const item = changeAttempt.parse({
        sessionId: shift.id, movementId: row.id, currencyCode: shift.currencyCode, currencyMinorUnit: digits, kind: row.kind,
        body: { ...body, requestId: generateId(), reason: reason.trim(), reviewVersion: review.reviewVersion },
      });
      const result = await postOrCheck(scope, changeKey, item, "new", t);
      if (result.error) {
        setError(result.error);
        setReview(undefined);
      } else if (result.saved) {
        close(cancelling ? t("Mutasi laci dibatalkan.", "Movement cancelled.") : t("Koreksi laci tersimpan.", "Correction saved."));
      }
    } catch {
      if (!review) setError(t("Pratinjau belum tersedia. Coba lagi.", "Preview unavailable. Try again."));
      else close(t("Hasil belum diketahui. Tutup riwayat untuk memeriksa perubahan laci.",
        "Unconfirmed. Close history to check the drawer change."));
    } finally {
      held.current = false;
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={visible => { if (!visible && !busy) close(); }}>
    <DialogContent showCloseButton={!busy} className="max-h-[92dvh] grid-cols-1 overflow-y-auto p-4 text-sm wrap-anywhere sm:p-6 print:hidden">
      <div className="space-y-1 pr-8">
        <DialogTitle>{cancelling ? t("Batalkan mutasi", "Cancel movement") : t("Koreksi mutasi", "Correct movement")}</DialogTitle>
        <DialogDescription>{heading} · {shiftTime(row.createdAt, locale)}</DialogDescription>
      </div>
      <div className="bk-paper space-y-2 p-3">
        <p>{t("Semula", "Before")} · {terms(shift, { ...row, description: row.reason })}</p>
        {review?.after && <p className="font-medium">{t("Menjadi", "After")} · {terms(shift, review.after)}</p>}
        {review && <div className="bk-perforation space-y-1 pt-2">
          <p className="font-medium">{t("Saldo laci", "Drawer balance")}</p>
          <p className="bk-amount">{money(shift, review.expectedBefore)} → {money(shift, review.expectedAfter)}</p>
          {review.differenceBefore != null && review.differenceAfter != null && <>
            <p className="font-medium">{t("Selisih saat tutup sif", "Closing variance")}</p>
            <p className="bk-amount">{money(shift, review.differenceBefore)} → {money(shift, review.differenceAfter)}</p>
          </>}
        </div>}
        <CashBalances balances={review?.counterBalances} shift={shift} t={t} />
      </div>
      {!review && !cancelling && <fieldset disabled={busy} className="min-w-0 space-y-3" onChange={() => setError("")}>
        {!expense && <label className="grid grid-cols-1 gap-1">
          {row.kind === "in" ? t("Rekening asal", "From account") : t("Rekening tujuan", "To account")}
          <select className="min-h-11 w-full min-w-0 truncate rounded-md border bg-card px-2 text-base"
            value={account} onChange={e => setAccount(e.target.value)}>
            <option value="">{t("Pilih rekening", "Choose account")}</option>
            {accounts?.map(item => <option key={item.id} value={item.id}>
              {item.kind === "cash" ? t("Kas", "Cash") : "Bank"} · {item.account}
            </option>)}
          </select>
          {accounts === null && <span role="alert">{t("Gagal memuat rekening. Buka ulang.", "Reopen to load accounts.")}</span>}
        </label>}
        <label className="grid gap-1">{t("Nominal baru", "New amount")}
          <Input inputMode={digits ? "decimal" : "numeric"} maxLength={24} value={amount} onChange={e => setAmount(e.target.value)}
            aria-invalid={!(value > 0)} />
        </label>
        {!(value > 0) && <p role="alert">{t("Masukkan nominal lebih dari nol.", "Enter a positive amount.")}</p>}
        <label className="grid gap-1">{t("Keterangan baru", "New description")}
          <Input value={description} maxLength={500} onChange={e => setDescription(e.target.value)} required />
        </label>
      </fieldset>}
      <p>{expense ? t("Pengeluaran terkait ikut berubah.", "The linked expense will also change.") :
        t("Catatan transfer ikut berubah. Pastikan uang sebenarnya sudah sesuai.", "The transfer record changes too. Verify actual funds.")}</p>
      {review && <label className="grid gap-1">{t("Alasan perubahan", "Reason for change")}
        <Input value={reason} maxLength={500} onChange={e => setReason(e.target.value)} disabled={busy} required />
      </label>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {review && <Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>{t("Kembali", "Back")}</Button>}
        <Button className="grow" variant={review && cancelling ? "destructive" : "default"} onClick={submit}
          disabled={!isOnline || busy || !valid || (!!review && !reason.trim())}>
          {busy ? t("Memproses…", "Working…") : !review ? t("Tinjau perubahan", "Review change") :
            cancelling ? t("Konfirmasi pembatalan", "Confirm cancellation") : t("Simpan koreksi", "Save correction")}
        </Button>
      </div>
    </DialogContent>
  </Dialog>;
}
