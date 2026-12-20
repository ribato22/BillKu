"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { base, money, type BankEntry } from "./reconciliation";

type Review = { reviewVersion: string; existingCount: number; nearbyCount: number; possibleDuplicate: boolean; accountRegistered: boolean };

export default function ExpenseDialog({ entry, onClose, onMatch, onSaved, onReload }: {
  entry: BankEntry; onClose: () => void; onMatch: () => void; onSaved: () => void; onReload: () => void;
}) {
  const locale = useLocale();
  const txt = (id: string, en: string) => locale === "id" ? id : en;
  const t = useTranslations("expenses"), common = useTranslations("common");
  const bank = useTranslations("bankReconciliation"), correct = useTranslations("bankCorrection");
  const categories = {
    operational: t("categoryOperational"), material: t("categoryMaterial"), salary: t("categorySalary"),
    utilities: t("categoryUtilities"), marketing: t("categoryMarketing"), other: t("categoryOther"),
  };
  const { isOnline, sync } = useSync();
  const title = useRef<HTMLHeadingElement>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [categoryType, setCategory] = useState("operational");
  const [description, setDescription] = useState((entry.description.trim() || entry.reference).slice(0, 250));
  const [review, setReview] = useState<Review | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [separate, setSeparate] = useState(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const matches = !!review?.existingCount;
  const close = stale || pending ? onReload : onClose;
  const amount = money(entry.amount, entry, locale);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(entry.date));
  const enabled = isOnline && !busy && !!description.trim() && (!review?.possibleDuplicate || accepted) &&
    (!review?.nearbyCount || separate);

  async function submit() {
    if (!enabled || lock.current || !navigator.onLine || matches || stale) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const input = { categoryType, description: description.trim(), expectedVersion: entry.version };
      // Retain the exact body if the original confirmation reached the server but the reply was lost.
      const body = pending || JSON.stringify(review ? { ...input, reviewVersion: review.reviewVersion,
        requestId: generateId(), acceptWarnings: accepted, ...(separate && { separateExpense: true }) } : input);
      if (review) setPending(body);
      const path = base + "/" + encodeURIComponent(entry.id) + "/expense";
      const response = await authService.fetchWithAuth(review ? path : path + "/preview", { method: "POST", body });
      if ([400, 401, 403, 404, 409, 422].includes(response.status)) {
        setStale(true);
        setPending("");
        const message = (await response.json().catch(() => null))?.message;
        setError(response.status === 403 ? correct("denied") :
          locale === "id" && typeof message === "string" ? message :
            txt("Periksa status mutasi dan periode tutup buku.", "Check the latest entry and whether the period is closed."));
        return;
      }
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (!review) {
        if (!data?.reviewVersion || !Number.isInteger(data.existingCount) || !Number.isInteger(data.nearbyCount) ||
            typeof data.possibleDuplicate !== "boolean" ||
            typeof data.accountRegistered !== "boolean") throw new Error();
        setReview(data);
        setDescription(input.description);
        setAccepted(false);
        setSeparate(false);
      } else {
        if (data?.id !== entry.id || data.recordKind !== "expense" || !data.recordId) throw new Error();
        onSaved();
        void sync();
      }
    } catch {
      setError(review ? txt("Hasil penyimpanan belum diketahui. Periksa lagi dengan permintaan yang sama.",
        "The result is unknown. Check again with the same request.") :
        txt("Pratinjau belum tersedia. Coba lagi.", "Could not load the preview. Try again."));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg" showCloseButton={!busy}
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle tabIndex={-1} ref={title} className="outline-none">{txt("Catat pengeluaran", "Record expense")}</DialogTitle>
        <DialogDescription className="break-words">{entry.account} · {date} WIB · {entry.reference}</DialogDescription>
        <p className="text-xl font-semibold tabular-nums">{amount}</p>
      </DialogHeader>
      <div className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm">
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!stale && <>
          <label className="grid gap-1.5 font-medium">{t("categoryColumn")}
            <select className="h-11 rounded-md border bg-background px-3 disabled:opacity-80" value={categoryType}
              onChange={event => setCategory(event.target.value)} disabled={busy || !!review}>
              {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5 font-medium">{t("descriptionColumn")}
            <Textarea value={description} required maxLength={250} readOnly={!!review} disabled={busy}
              onChange={event => setDescription(event.target.value)} />
          </label>
          {review && (matches ?
            <p role="status" className="rounded-lg bg-muted p-3">{txt(
              "Ada catatan dengan tanggal dan nominal yang sama. Cocokkan dengan catatan tersebut agar tidak tercatat dua kali.",
              "There are existing records for this date and amount. Match one to avoid recording the expense twice.")}</p> :
            <>
              <p role="status">{txt("Satu pengeluaran akan dicatat dan langsung dicocokkan dengan mutasi ini.",
                "One expense will be recorded and matched to this statement entry.")}</p>
              {!review.accountRegistered && <p className="text-muted-foreground">{txt(
                "Rekening ini belum terdaftar di Buku Kas. Pengeluaran mengikuti tautan mutasi hingga rekening ditambahkan.",
                "This bank is not in the cash book yet. The expense follows the statement match until you add the account.")}</p>}
              {review.nearbyCount > 0 && <div className="space-y-2 rounded-lg border border-amber-400/60 px-3 pt-3">
                <p id="nearby-expense-hint">{bank("nearbyExpense", { count: review.nearbyCount })}</p>
                <Button type="button" variant="outline" className="h-11 w-full" disabled={busy || !isOnline || !!pending} onClick={onMatch}>
                  {txt("Pilih catatan", "Choose a record")}
                </Button>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 font-medium">
                  <input type="checkbox" aria-describedby="nearby-expense-hint" className="size-5 shrink-0 accent-primary"
                    checked={separate} disabled={busy || !!pending} onChange={event => setSeparate(event.target.checked)} />
                  {txt("Ini pengeluaran berbeda", "This is a separate expense")}
                </label>
              </div>}
              {review.possibleDuplicate && <label className="flex items-start gap-2 rounded-lg border border-amber-400 p-3">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={accepted} disabled={busy || !!pending}
                  onChange={event => setAccepted(event.target.checked)} />
                {txt("Ada mutasi serupa di rekening lain. Saya sudah memastikan ini pengeluaran terpisah.",
                  "Another account has a similar entry. I confirmed this is a separate expense.")}
              </label>}
            </>)}
        </>}
      </div>
      <div className="space-y-3 border-t p-4">
        {!isOnline && <p role="status" className="text-sm">{txt("Hubungkan ke internet untuk melanjutkan.", "Connect to continue.")}</p>}
        <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
          {review && !pending && !stale && !matches ?
            <Button variant="outline" className="h-11" disabled={busy} onClick={() => { setReview(null); setError(""); }}>
              {txt("Ubah", "Edit")}
            </Button> :
            <Button variant="outline" className="h-11" disabled={busy} onClick={close}>{common("cancel")}</Button>}
          {stale ? <Button className="min-h-11 whitespace-normal" onClick={onReload}>{correct("reload")}</Button> :
            matches ? <Button className="min-h-11 whitespace-normal" onClick={onMatch} disabled={!isOnline}>
              {txt("Pilih catatan", "Choose a record")}
            </Button> :
            <Button className="min-h-11 whitespace-normal" disabled={!enabled} onClick={submit}>
              {busy ? bank("saving") : pending ? txt("Periksa hasil", "Check result") :
                review ? txt("Simpan dan cocokkan", "Save and match") : txt("Tinjau pengeluaran", "Review expense")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
