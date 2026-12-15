"use client";

import { useRef, useState, type FormEvent } from "react";
import { History } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { base, money, useLedgerPage } from "./reconciliation";

const endpoint = base + "/imports";
const limit = 10;
type Account = { id: string; account: string; currencyCode: string; date: string };
type Props = { accounts: Account[]; revision: number; onChange: () => void };
type Action = "move" | "cancel";
type Batch = {
  id: string; account: string; accountId: string | null; createdAt: string | null; legacy: boolean; revision: number;
  cancelledAt: string | null; count: number; from: string; to: string; currencies: string[];
  blocked: "linked" | "closed" | null; hasHistory: boolean; references: string[];
  changes: { action: Action; reason: string; actorName: string; source: string; target: string | null; createdAt: string }[];
};
type Review = {
  source: string; target: string | null; count: number; from: string; to: string; reviewVersion: string;
  rows: { date: string; reference: string; amount: number; direction: "incoming" | "outgoing"; currencyCode: string; currencyMinorUnit: number }[];
  warnings: { reference: string; account: string }[];
};
type Selection = { batch: Batch; action: Action };
type Query = { revision: number; action: "move"; accountId: string } | { revision: number; action: "cancel" };
type Attempt = {
  id: string; source: string; target: string | null; count: number;
  body: Query & { reviewVersion: string; requestId: string; reason: string; acceptWarnings?: true };
};

function useCopy() {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const range = (b: { count: number; from: string; to: string }) =>
    t(`${b.count} mutasi`, `${b.count} ${b.count === 1 ? "entry" : "entries"}`) + " · " +
    (b.from === b.to ? b.from : b.from + " – " + b.to) + " WIB";
  return { locale, t, range };
}

function targets(batch: Batch, accounts: Account[]) {
  const key = (name: string) => name.trim().normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
  return accounts.filter(a => a.id !== batch.accountId && key(a.account) !== key(batch.account) && a.date <= batch.from &&
    batch.currencies.length === 1 && batch.currencies[0] === a.currencyCode);
}

function readAttempt(key: string): Attempt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item?.id && item.body?.requestId && item.body.reviewVersion &&
      ["move", "cancel"].includes(item.body.action) ? item : null;
  } catch { return null; }
}

const scroll = "min-h-0 space-y-3 overflow-y-auto px-5 py-4 text-sm wrap-anywhere";
const footer = "flex-row flex-wrap items-center justify-end gap-2 border-t p-4";

export function ImportHistory(props: Props) {
  const { user, business, role } = useAuth();
  if (role !== "owner" || !business || !user) return null;
  const key = ["bank-import", business.id, user.id].join(":");
  return <HistoryDialog key={key} storageKey={key} {...props} />;
}

function HistoryDialog({ accounts, revision, onChange, storageKey }: Props & { storageKey: string }) {
  const { t, locale } = useCopy();
  const { isOnline } = useSync();
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pending, setPending] = useState(() => readAttempt(storageKey));
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const history = t("Riwayat impor", "Import history");
  const retry = t("Periksa perubahan impor", "Check import changes");

  async function save(attempt: Attempt) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    try { sessionStorage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* Keep the request in memory. */ }
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + encodeURIComponent(attempt.id) + "/change", {
        method: "POST", body: JSON.stringify(attempt.body),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.data?.id) {
        setMessage({ error: false, text: attempt.body.action === "move"
          ? t("Impor dipindahkan.", "Import moved.") : t("Impor dibatalkan.", "Import cancelled.") });
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const fallback = t("Tinjau kembali mutasi dan rekening sebelum mencoba lagi.", "Review the entries and account before retrying.");
        setMessage({ error: true, text: locale === "id" && typeof result?.message === "string" ? result.message : fallback });
      } else throw Error();
      try { sessionStorage.removeItem(storageKey); } catch { /* Already handled in memory. */ }
      setPending(null);
      setSelection(null);
      onChange();
    } catch {
      setPending(attempt);
    } finally { sending.current = false; setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={value => {
    if (sending.current) return;
    setSelection(null);
    setMessage(null);
    setOpen(value);
  }}>
    <DialogTrigger asChild><Button variant="outline" className="min-h-11"><History aria-hidden />{pending ? retry : history}</Button></DialogTrigger>
    <DialogContent showCloseButton={!saving} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">{pending ? retry : !selection ? history :
          selection.action === "move" ? t("Pindahkan impor", "Move import") : t("Batalkan impor", "Cancel import")}</DialogTitle>
        <DialogDescription>{t("Perubahan hanya berlaku pada catatan mutasi di BillKu.", "Changes only affect statement entries in BillKu.")}</DialogDescription>
      </DialogHeader>
      {!isOnline && <p className="px-5 pt-3 text-sm" role="status">{t("Hubungkan internet untuk melanjutkan.", "Reconnect to continue.")}</p>}
      {pending ? <div className={scroll}>
        <p role="alert">{t("Hasil perubahan belum diketahui. Periksa permintaan yang sama.", "The result is unknown. Retry the same request.")}</p>
        <p className="font-medium">{pending.source} → {pending.target ?? t("Pembatalan", "Cancellation")} · {pending.count}</p>
        <p>{pending.body.reason}</p>
        <Button className="min-h-11" disabled={saving || !isOnline} onClick={() => save(pending)}>{saving ? common("loading") : retry}</Button>
      </div> : selection ? <ReviewChange selection={selection} accounts={accounts} online={isOnline} saving={saving}
        save={save} back={() => setSelection(null)} /> : <>
        <div className={scroll}>
          {message && <p className={message.error ? "text-destructive" : "font-medium text-primary"} role={message.error ? "alert" : "status"}>{message.text}</p>}
          <BatchList revision={revision} accounts={accounts} online={isOnline} select={value => { setMessage(null); setSelection(value); }} />
        </div>
        <DialogFooter className={footer}>
          <Button variant="outline" className="min-h-11" onClick={() => setOpen(false)}>{common("close")}</Button>
        </DialogFooter>
      </>}
    </DialogContent>
  </Dialog>;
}

function ReviewChange({ selection, accounts, online, saving, save, back }: {
  selection: Selection; accounts: Account[]; online: boolean; saving: boolean;
  save: (attempt: Attempt) => void; back: () => void;
}) {
  const { t, range, locale } = useCopy();
  const common = useTranslations("common");
  const bank = useTranslations("bankReconciliation");
  const { batch, action } = selection;
  const moving = action === "move";
  const available = targets(batch, accounts);
  const [accountId, setAccountId] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<{ query: Query; review: Review } | null>(null);
  const [accept, setAccept] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const review = preview?.review;
  const busy = saving || checking;
  const target = available.find(a => a.id === accountId);
  const ready = preview ? !review?.warnings.length || accept : !!reason.trim() && (!moving || !!target);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !online || !navigator.onLine || !ready) return;
    if (preview) {
      const { source, target, count, reviewVersion, warnings } = preview.review;
      return save({ id: batch.id, source, target, count, body: { ...preview.query, reviewVersion,
        requestId: generateId(), reason: reason.trim(), ...(warnings.length && { acceptWarnings: true as const }) } });
    }
    setChecking(true);
    setError("");
    const query: Query = moving ? { action, revision: batch.revision, accountId } : { action, revision: batch.revision };
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + encodeURIComponent(batch.id) + "/preview", {
        method: "POST", body: JSON.stringify(query),
      });
      const body = await response.json().catch(() => null);
      const data: Review = body?.data;
      if (!response.ok || !data?.reviewVersion || data.count !== batch.count || data.rows?.length !== data.count ||
          data.source !== batch.account || data.target !== (target?.account ?? null) || !Array.isArray(data.warnings)) {
        const message = t("Periksa kembali riwayat impor dan rekening.", "Review the import history and account again.");
        setError(locale === "id" && response.status < 500 && typeof body?.message === "string" ? body.message : message);
        return;
      }
      setPreview({ query, review: data });
    } catch {
      setError(t("Pratinjau belum bisa dimuat. Coba lagi.", "Could not load the preview. Try again."));
    } finally { setChecking(false); }
  }

  return <form onSubmit={submit} className="flex min-h-0 flex-col">
    <div key={review ? "preview" : "edit"} className={scroll}>
      <div className="space-y-1 rounded-lg bg-muted/50 p-3">
        <h3 className="font-semibold">{batch.account}{review?.target && " → " + review.target}</h3>
        <p>{range(review ?? batch)}</p>
        <p>{moving ? t("Seluruh mutasi impor ini akan dipindahkan bersama.", "All entries in this import will move together.") :
          t("Mutasi dari impor ini akan dihapus dari daftar. Riwayat impor tetap tersimpan.",
            "These entries will be removed from the statement list. Import history will be kept.")}</p>
      </div>
      {review ? <>
        <p>{reason.trim()}</p>
        {!!review.warnings.length && <div className="space-y-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 text-amber-950 dark:bg-amber-950 dark:text-amber-100">
          <p className="font-semibold">{t("Mutasi serupa di rekening lain", "Similar entries in other accounts")}</p>
          <ul className="list-inside list-disc">
            {review.warnings.map((w, i) => <li key={i}>{w.reference} · {w.account}</li>)}
          </ul>
          <label className="flex min-h-11 cursor-pointer items-start gap-2 pt-2">
            <input type="checkbox" checked={accept} disabled={busy} className="size-5 shrink-0 accent-primary"
              onChange={e => setAccept(e.target.checked)} />
            {t("Saya sudah memeriksa kemungkinan mutasi ganda.", "I checked these entries for duplicates.")}
          </label>
        </div>}
        <ul className="divide-y">
          {review.rows.map(row => <li key={row.reference} className="py-2">
            <p className="font-medium">{row.reference}</p>
            <p className="flex flex-wrap justify-between gap-x-2">
              <span>{row.date} WIB · {bank(row.direction)}</span>
              <span className="font-medium tabular-nums">{money(row.amount, row, locale)}</span>
            </p>
          </li>)}
        </ul>
      </> : <fieldset disabled={busy} className="min-w-0 space-y-4">
        {moving && <label className="grid min-w-0 gap-1.5">{t("Rekening tujuan", "Destination account")}
          <select required value={accountId} onChange={e => { setError(""); setAccountId(e.target.value); }}
            className="h-11 w-full min-w-0 rounded-md border bg-background px-2">
            <option value="">{t("Pilih rekening bank", "Choose a bank account")}</option>
            {available.map(a => <option key={a.id} value={a.id}>{a.account} · {a.currencyCode}</option>)}
          </select>
        </label>}
        <label className="grid gap-1.5">{moving ? t("Alasan pemindahan", "Reason for moving") : t("Alasan pembatalan", "Reason for cancellation")}
          <Textarea required maxLength={500} rows={2} value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </fieldset>}
    </div>
    <DialogFooter className={footer}>
      <Button type="button" variant="outline" className="min-h-11" disabled={busy}
        onClick={() => { if (!review) return back(); setPreview(null); setAccept(false); }}>{common("back")}</Button>
      <Button type="submit" variant={review && !moving ? "destructive" : "default"} className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal"
        disabled={busy || !ready || !online}>
        {busy ? common("loading") : !review ? t("Tinjau perubahan", "Review changes") : moving
          ? t("Simpan pemindahan", "Confirm move") : t("Ya, batalkan impor", "Yes, cancel import")}
      </Button>
    </DialogFooter>
  </form>;
}

function BatchList({ accounts, revision, select, online }: Omit<Props, "onChange"> & {
  select: (selection: Selection) => void; online: boolean;
}) {
  const { locale, t, range } = useCopy();
  const common = useTranslations("common");
  const bank = useTranslations("bankReconciliation");
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const result = useLedgerPage<Batch>(endpoint + "?page=" + page + "&pageSize=" + limit, revision + retry);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  if (!result) return <p role="status">{common("loading")}</p>;
  if (result.error) return <div className="space-y-2">
    <p role="alert">{t("Riwayat impor belum bisa dimuat.", "Could not load the import history.")}</p>
    <Button variant="outline" disabled={!online} onClick={() => setRetry(n => n + 1)}>{common("tryAgain")}</Button>
  </div>;
  if (!result.total) return <p>{t("Belum ada mutasi yang diimpor.", "No statements have been imported.")}</p>;
  const pages = Math.ceil(result.total / limit);
  return <>
    <ol className="divide-y">
      {result.data.map(batch => {
        const canMove = targets(batch, accounts).length > 0;
        return <li key={batch.id} className="space-y-2 py-4 first:pt-0">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <h3 className="font-semibold">{batch.account} · {batch.currencies.join(", ")}</h3>
            <span className="text-xs text-muted-foreground">{batch.legacy ? t("Impor lama", "Earlier import") :
              batch.createdAt && dates.format(new Date(batch.createdAt)) + " WIB"}</span>
          </div>
          <p>{range(batch)}</p>
          {batch.references.length > 3 ? <details>
            <summary className="min-h-11 cursor-pointer py-3 text-muted-foreground">
              {t("Referensi", "References")} · {batch.references.slice(0, 2).join(" · ")} …
            </summary>
            <p className="text-xs text-muted-foreground">{batch.references.join(" · ")}</p>
          </details> : <p className="text-xs text-muted-foreground">{batch.references.join(" · ")}</p>}
          {batch.cancelledAt ? <p className="font-medium">{t("Impor dibatalkan", "Import cancelled")} · {dates.format(new Date(batch.cancelledAt))} WIB</p>
            : batch.blocked ? <p className="text-amber-800 dark:text-amber-300">
              {batch.blocked === "closed" ? t("Periode ini sudah ditutup.", "This period is closed.") :
                t("Lepaskan pencocokan mutasi sebelum memindahkan impor.", "Unlink matched entries before moving this import.")}
            </p> : <>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" className="min-h-11" disabled={!online || !canMove}
                  onClick={() => select({ batch, action: "move" })}>{t("Pindahkan impor", "Move import")}</Button>
                <Button variant="ghost" className="min-h-11 text-destructive" disabled={!online || batch.hasHistory}
                  onClick={() => select({ batch, action: "cancel" })}>{t("Batalkan impor", "Cancel import")}</Button>
              </div>
              {!canMove && <p className="text-muted-foreground">{t(
                "Tujuan harus berupa rekening bank lain dengan mata uang yang sama dan aktif sejak mutasi pertama.",
                "Choose another bank account in the same currency, active since the first entry.")}</p>}
              {batch.hasHistory && <p className="text-muted-foreground">{t(
                "Impor dengan riwayat pencocokan tidak bisa dibatalkan.", "Imports with a matching history cannot be cancelled.")}</p>}
            </>}
          {!!batch.changes.length && <details>
            <summary className="min-h-11 cursor-pointer py-3 font-medium">{t("Riwayat perubahan", "Change history")} ({batch.changes.length})</summary>
            <ol className="divide-y rounded-lg bg-muted/50 px-3">
              {batch.changes.map((change, i) => <li key={i} className="space-y-1 py-3">
                <p className="font-medium">{change.source} → {change.target ?? t("Dibatalkan", "Cancelled")}</p>
                <p>{change.reason}</p>
                <p className="text-xs text-muted-foreground">{change.actorName} · {dates.format(new Date(change.createdAt))} WIB</p>
              </li>)}
            </ol>
          </details>}
        </li>;
      })}
    </ol>
    {pages > 1 && <nav className="flex flex-wrap items-center gap-2 border-t pt-3">
      <span className="mr-auto">{bank("page", { page, pages })}</span>
      <Button variant="outline" className="min-h-11" disabled={page <= 1} onClick={() => setPage(page - 1)}>{common("previous")}</Button>
      <Button variant="outline" className="min-h-11" disabled={page >= pages} onClick={() => setPage(page + 1)}>{common("next")}</Button>
    </nav>}
  </>;
}
