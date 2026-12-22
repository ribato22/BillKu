"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { useLocale } from "next-intl";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { InvoiceCurrency } from "@/components/use-business-currency";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { handoverSources, shiftTime, type HandoverEntry, type Shift } from "./types";

const nonnegative = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]);
const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const handover = z.object({
  id: z.string().min(1).optional(),
  closingCash: nonnegative.nullable().optional(),
  closedAt: timestamp.optional(),
  openingCount: z.object({ id: z.string().min(1), countedAt: timestamp, amount: nonnegative }).optional(),
  handoverVersion: z.string().min(1).optional(),
  expectedOpeningCash: z.union([z.number().int(), z.string().regex(/^-?\d+$/)]).optional(),
  handoverEntries: z.array(z.object({
    kind: z.enum(["in", "out", "expense"]),
    source: z.enum(handoverSources).optional(),
    interDrawer: z.boolean().optional(),
    amount: nonnegative,
    date: z.iso.date(),
  })).optional(),
}).refine(row => {
  if (row.openingCount) {
    if (row.id || row.closedAt || row.closingCash !== undefined) return false;
  } else {
    if (!row.id || !row.closedAt || row.closingCash === undefined) return false;
    if (!row.handoverEntries?.length) return !row.handoverVersion && row.expectedOpeningCash == null;
  }
  const base = row.openingCount?.amount ?? row.closingCash;
  if (!row.handoverEntries || !row.handoverVersion || row.expectedOpeningCash == null || base == null) return false;
  const expected = row.handoverEntries.reduce((sum, item) =>
    item.kind === "in" ? sum + BigInt(item.amount) : sum - BigInt(item.amount), BigInt(base));
  return expected === BigInt(row.expectedOpeningCash);
}).nullable();

export type OpeningFields = {
  drawerAccountId?: string; previousSessionId?: string; openingReason?: string; handoverVersion?: string;
};
export type StartShift = (amount: number, fields: OpeningFields) => void;

export function IntershiftEntries({ entries, expected, code, digits, sinceCount }: {
  entries: HandoverEntry[]; expected: MinorAmount; code: string; digits: number; sinceCount?: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  function label({ kind, source, interDrawer }: HandoverEntry) {
    const incoming = kind === "in";
    switch (source) {
      case "cashCount": return t("Penyesuaian kas", "Cash count adjustment");
      case "payment": return incoming ? t("Pembayaran faktur", "Invoice payment")
        : t("Koreksi pembayaran faktur", "Invoice payment correction");
      case "pos": return t("Penjualan kasir", "POS sale");
      case "posRefund": return t("Pengembalian dana kasir", "POS refund");
      case "balanceRefund": return incoming ? t("Koreksi pengembalian saldo", "Balance refund correction")
        : t("Pengembalian saldo pelanggan", "Customer balance refund");
      case "supplierPayment": return incoming ? t("Koreksi pembayaran pemasok", "Supplier payment correction")
        : t("Pembayaran pemasok", "Supplier payment");
      case "supplierRefund": return incoming ? t("Pengembalian dari pemasok", "Supplier refund")
        : t("Koreksi pengembalian pemasok", "Supplier refund correction");
      case "saleRefund": return incoming ? t("Koreksi retur penjualan", "Sales refund correction")
        : t("Pengembalian dana penjualan", "Sales refund");
    }
    if (kind === "expense") return t("Pengeluaran", "Expense");
    if (interDrawer) return incoming ? t("Dari laci lain", "From another drawer") : t("Ke laci lain", "To another drawer");
    return incoming ? t("Transfer masuk", "Incoming transfer") : t("Transfer keluar", "Outgoing transfer");
  }
  const title = sinceCount ? t("Mutasi sejak hitung kas", "Movements since the cash count")
    : t("Mutasi antarsif", "Between-shift movements");
  return <section aria-label={title} className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
    <h3 className="font-semibold">{title}</h3>
    <ul className="max-h-44 divide-y overflow-auto">
      {entries.map((entry, index) => <li key={index} className="flex flex-wrap items-center justify-between gap-x-2 py-1">
        <span>{label(entry)}
          <time dateTime={entry.date} className="block text-xs text-muted-foreground">
            {date.format(new Date(entry.date))}
          </time>
        </span>
        <span className="bk-amount">{entry.kind === "in" ? "+" : "−"}{formatMoney(entry.amount, code, digits)}</span>
      </li>)}
    </ul>
    <div className="flex flex-wrap justify-between gap-x-2 border-t border-dashed pt-2">
      <span>{t("Uang awal seharusnya", "Expected opening cash")}</span>
      <strong className="bk-amount">{formatMoney(expected, code, digits)}</strong>
    </div>
  </section>;
}

export function OpeningHandover({ drawer, revision, currency, amount, start, disabled }: {
  drawer?: string; revision: number; currency: InvoiceCurrency | null; amount: number; start: StartShift; disabled: boolean;
}) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ revision: number; retry: number; occupied?: boolean; data?: z.infer<typeof handover> }>();
  const [note, setNote] = useState<{ key: string; text: string }>();
  const [confirmed, setConfirmed] = useState("");
  useEffect(() => {
    if (!drawer) return;
    const controller = new AbortController();
    const scope = authService.getCacheScope();
    const active = () => !controller.signal.aborted && authService.getCacheScope() === scope;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    authService.fetchWithAuth("/pos/sessions/handover?drawerAccountId=" + encodeURIComponent(drawer), {
      signal, cache: "no-store",
    }).then(async res => {
      if (!res.ok) {
        if (active()) setResult({ revision, retry, occupied: res.status === 409 });
        return;
      }
      const data = handover.parse((await res.json()).data);
      if (active()) setResult({ revision, retry, data });
    }).catch(() => { if (active()) setResult({ revision, retry }); });
    return () => controller.abort();
  }, [drawer, revision, retry]);

  const current = result?.revision === revision && result.retry === retry;
  const previous = current && drawer ? result.data : undefined;
  const count = previous?.openingCount;
  const base = count?.amount ?? previous?.closingCash;
  const countedAt = count?.countedAt ?? previous?.closedAt;
  const expected = previous?.expectedOpeningCash ?? base;
  const diff = expected != null && Number.isSafeInteger(amount) ? BigInt(amount) - BigInt(expected) : null;
  const mismatch = diff != null && diff !== BigInt(0);
  const version = previous?.handoverVersion;
  const hasMovements = !!previous?.handoverEntries?.length;
  const key = (count?.id ?? previous?.id) + ":" + (version ?? "");
  const reason = note?.key === key ? note.text : "";
  const checked = confirmed === key;
  const waiting = !!drawer && previous === undefined;
  return <>
    {waiting && (!current ? <p role="status" className="text-sm">{t("Memeriksa serah terima…", "Checking handover…")}</p> :
      <div className="space-y-2 text-sm">
        <p role="alert" className="text-destructive">{result.occupied
          ? t("Laci masih dipakai. Periksa lagi setelah sif sebelumnya ditutup.", "Drawer in use. Check again after the previous shift closes.")
          : t("Serah terima gagal dimuat.", "Could not load the handover.")}</p>
        <Button variant="outline" onClick={() => setRetry(value => value + 1)}>{t("Periksa lagi", "Check again")}</Button>
      </div>)}
    {previous && currency && <div className="bk-perforation grid gap-2 pt-3 text-sm wrap-anywhere">
      {countedAt && <p className="text-muted-foreground">{shiftTime(countedAt, locale)}</p>}
      <div className="flex flex-wrap justify-between gap-2">
        <span>{count ? t("Hitungan kas fisik terakhir", "Last physical cash count") : t("Uang akhir sif sebelumnya", "Previous closing cash")}</span>
        <strong className="bk-amount">{base == null ? "—" : formatMoney(base, currency.code, currency.minorUnit)}</strong>
      </div>
      {hasMovements && previous.handoverEntries && expected != null && <>
        <IntershiftEntries sinceCount={!!count} entries={previous.handoverEntries} expected={expected} code={currency.code} digits={currency.minorUnit} />
        <label className="flex min-h-11 items-start gap-2 py-1">
          <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-primary" disabled={disabled}
            checked={checked} onChange={e => setConfirmed(e.target.checked ? key : "")} />
          {count ? t("Saya sudah memeriksa mutasi ini dan memastikan uang berpindah setelah kas dihitung.",
            "I checked that these movements took place after the cash count.")
            : t("Saya sudah memeriksa mutasi ini dan memastikan uang berpindah setelah sif sebelumnya ditutup.",
            "I checked that these movements took place after the previous shift closed.")}
        </label>
      </>}
      {base != null && <div aria-live="polite" className="flex flex-wrap justify-between gap-2">
        <span>{t("Selisih awal", "Opening difference")}</span>
        <strong className="bk-amount">{diff == null ? "—" : formatMoney(String(diff), currency.code, currency.minorUnit)}</strong>
      </div>}
      {mismatch && <label className="grid gap-1 font-medium">{t("Alasan selisih awal", "Reason for opening difference")}
        <Input required maxLength={500} value={reason} disabled={disabled}
          onChange={e => setNote({ key, text: e.target.value })} />
      </label>}
    </div>}
    <Button className="w-full" disabled={disabled || waiting || !Number.isSafeInteger(amount) || (mismatch && !reason.trim()) || (hasMovements && !checked)}
      onClick={() => start(amount, { drawerAccountId: drawer, previousSessionId: previous?.id,
        openingReason: mismatch ? reason.trim() : undefined, handoverVersion: version })}>
      {t("Buka sif", "Open shift")}<ArrowRight aria-hidden />
    </Button>
  </>;
}

export function ShiftReview({ shift, onSaved, reload }: {
  shift: Shift; onSaved: (updated: Shift) => void; reload: () => void;
}) {
  const locale = useLocale();
  const { role, business } = useAuth();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const writing = useRef(false);
  const attempt = useRef<{ requestId: string; reason: string } | null>(null);
  const reason = note.trim();
  async function save() {
    if (writing.current || !reason || role !== "owner" || !business || authService.getCacheScope() !== business.id) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    if (attempt.current?.reason !== reason) attempt.current = { reason, requestId: generateId() };
    try {
      const res = await authService.fetchWithAuth("/pos/sessions/" + shift.id + "/review", {
        method: "POST", signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ ...attempt.current, expectedVersion: shift.shiftVersion }),
      });
      if (!res.ok) throw Error("Unconfirmed");
      const updated: Shift = (await res.json()).data;
      if (updated?.id !== shift.id || !updated.review || updated.needsReview) throw Error("Unconfirmed");
      onSaved(updated);
    } catch {
      setFailed(true);
      reload();
    } finally {
      setBusy(false);
      writing.current = false;
    }
  }
  if (role !== "owner" || !shift.closedAt) return null;
  if (!shift.needsReview) return shift.review && <div role="status" className="space-y-1">
    <p className="font-semibold text-primary">{t("Selisih selesai", "Difference resolved")}</p>
    <p>{shift.review.reason}</p>
    <p className="text-xs text-muted-foreground">{shift.review.actorName} · {shiftTime(shift.review.at, locale)}</p>
  </div>;
  return <div className="bk-perforation grid grid-cols-1 gap-2 pt-3">
    <label className="grid gap-1 font-medium">{t("Catatan penyelesaian", "Resolution note")}
      <Input required maxLength={500} value={note} disabled={busy} onChange={e => setNote(e.target.value)} />
    </label>
    <p className="text-muted-foreground">{t("Periksa selisih bersama kasir. Catatan ini tidak mengubah saldo kas.",
      "Check the difference with the cashier. This note does not change cash balances.")}</p>
    {failed && <p role="alert" className="text-destructive">{t("Penyelesaian belum terkonfirmasi. Periksa riwayat sebelum mencoba lagi.",
      "Resolution not confirmed. Check the shift history before retrying.")}</p>}
    <Button disabled={busy || !reason} onClick={save}>{t("Selesaikan selisih", "Resolve difference")}</Button>
  </div>;
}
