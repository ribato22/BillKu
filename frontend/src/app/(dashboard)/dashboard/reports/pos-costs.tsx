"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { ChevronRight, ReceiptText } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";

type Entry = {
  id: string; receiptNumber: string; date: string; currencyCode: string; currencyMinorUnit: number;
  revenue: MinorAmount; knownCost: MinorAmount; closed: boolean; reviewVersion: string;
  items: { id: string; productName: string; qty: number; costAmount: MinorAmount | null; editable: boolean }[];
  history: { createdAt: string; reason: string; knownCost: MinorAmount; costAfter: MinorAmount }[];
};
type Result = { receipts: Entry[]; page: number; totalPages: number };
type Filter = { currencyCode: string; from: string; to: string };
type Preview = { knownCost: MinorAmount; costAfter: MinorAmount; grossAfter: MinorAmount };
type Translate = (id: string, en: string) => string;

const money = (ticket: Entry, value: MinorAmount) => formatMoney(value, ticket.currencyCode, ticket.currencyMinorUnit);

export function PosCosts({ filter, missing, refresh }: { filter: Filter; missing: boolean; refresh: () => void }) {
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState({ missing, page: 1 });
  const [result, setResult] = useState<Result | null>();
  const [selected, setSelected] = useState<Entry>();
  const [saving, setSaving] = useState(false);
  const { currencyCode, from, to } = filter;

  function list(incomplete: boolean, page = 1) {
    setSelected(undefined);
    setResult(undefined);
    setQuery({ missing: incomplete, page });
  }
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ currencyCode, from, to, page: String(query.page), missing: query.missing ? "1" : "0" });
    async function read() {
      const response = await authService.fetchWithAuth("/pos/costs?" + params, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (!Array.isArray(data?.receipts)) throw Error();
      if (!controller.signal.aborted) setResult(data);
    }
    read().catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [open, query, from, to, currencyCode]);

  return <>
    <Button variant="outline" type="button" className="mt-2 min-h-11" onClick={() => { list(missing); setOpen(true); }}>
      <ReceiptText aria-hidden />{missing ? t("Lengkapi HPP struk", "Complete POS costs") : t("Riwayat HPP struk", "POS cost history")}
    </Button>
    <Dialog open={open} onOpenChange={value => { if (!saving) setOpen(value); }}>
      <DialogContent className="max-h-[92dvh] gap-0 overflow-hidden p-0 grid-rows-[auto_minmax(0,1fr)]" showCloseButton={!saving}>
        <DialogHeader className="border-b p-5 pr-11 text-left">
          <DialogTitle>{selected?.receiptNumber ?? t("HPP penjualan kasir", "POS cost of sales")}</DialogTitle>
          <DialogDescription>{selected ? selected.date + " WIB · " + currencyCode :
            t("Struk pada periode Laba Rugi yang dipilih", "Receipts in this profit and loss period") + " · " + currencyCode}</DialogDescription>
        </DialogHeader>
        {selected ? <Editor ticket={selected} t={t} saving={saving} setSaving={setSaving}
          back={() => list(query.missing, query.page)} done={() => { setOpen(false); refresh(); }} /> :
          <div className="min-w-0 space-y-3 overflow-y-auto p-4">
            <div className="flex gap-1 rounded-lg bg-muted p-1">
              {[true, false].map(incomplete => <Button type="button" className="min-h-11 flex-1 px-2" key={String(incomplete)}
                aria-pressed={query.missing === incomplete} variant={query.missing === incomplete ? "secondary" : "ghost"}
                onClick={() => list(incomplete)}>{incomplete ? t("Belum lengkap", "Incomplete") : t("Riwayat", "History")}</Button>)}
            </div>
            {result === undefined ? <p role="status">{t("Memuat struk…", "Loading receipts…")}</p> :
              !result ? <Button variant="outline" onClick={() => list(query.missing, query.page)}>{t("Muat ulang", "Reload")}</Button> :
              !result.receipts.length ? <p className="py-6 text-center text-sm text-muted-foreground">
                {query.missing ? t("Semua HPP struk sudah lengkap.", "All POS costs are complete.") :
                  t("Belum ada HPP yang diisi manual.", "No manually entered costs yet.")}</p> :
              <ul className="divide-y">{result.receipts.map(ticket => <li key={ticket.id}>
                <button type="button" className="flex w-full items-center gap-2 rounded-sm py-3 text-left text-sm hover:bg-muted"
                  onClick={() => setSelected(ticket)}>
                  <span className="min-w-0 flex-1"><strong className="break-all">{ticket.receiptNumber}</strong>
                    <span className="block text-muted-foreground">{ticket.date} WIB</span>
                    <span className="block truncate">{ticket.closed ? t("Bulan terkunci", "Closed period") :
                      ticket.items.filter(i => query.missing ? i.costAmount === null : i.editable).map(i => i.productName).join(", ")}</span>
                  </span>
                  <span className="bk-amount max-w-[42%] wrap-anywhere">{money(ticket, ticket.revenue)}</span><ChevronRight className="size-4" />
                </button>
              </li>)}</ul>}
            {result && result.totalPages > 1 && <div className="flex items-center justify-between text-sm">
              <Button variant="outline" disabled={query.page === 1} onClick={() => list(query.missing, query.page - 1)}>{t("Kembali", "Previous")}</Button>
              {query.page} / {result.totalPages}
              <Button variant="outline" disabled={query.page >= result.totalPages} onClick={() => list(query.missing, query.page + 1)}>{t("Lanjut", "Next")}</Button>
            </div>}
          </div>}
      </DialogContent>
    </Dialog>
  </>;
}

function Editor({ ticket, t, saving, setSaving, back, done }: {
  ticket: Entry; t: Translate; saving: boolean; setSaving: (busy: boolean) => void;
  back: () => void; done: () => void;
}) {
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const lock = useRef(false);
  const [requestId] = useState(generateId);
  const fmt = (value: MinorAmount) => money(ticket, value);
  const items = ticket.items.filter(item => item.editable && (item.costAmount === null || inputs[item.id]?.trim()))
    .map(item => ({ id: item.id, unitCost: toMinorUnits((inputs[item.id] ?? "").trim().replace(",", "."), ticket.currencyMinorUnit) }));
  const valid = !ticket.closed && !stale && !!reason.trim() && !!items.length && items.every(row => Number.isSafeInteger(row.unitCost));
  const frozen = !!preview || ticket.closed || saving || stale;
  const values = [
    [t("Penjualan sebelum pajak", "Revenue before tax"), ticket.revenue],
    [t("HPP yang diketahui", "Known cost"), ticket.knownCost],
    ...(preview ? [[t("HPP setelah disimpan", "New total cost"), preview.costAfter],
      [t("Laba kotor struk", "Receipt gross profit"), preview.grossAfter]] : []),
  ] as [string, MinorAmount][];

  async function submit() {
    if (!valid || lock.current) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      const body = { reviewVersion: ticket.reviewVersion, items, ...(preview && { reason: reason.trim(), requestId }) };
      const response = await authService.fetchWithAuth("/pos/costs/" + encodeURIComponent(ticket.id) + (preview ? "" : "/preview"), {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(25000),
      });
      if (response.status === 409 || response.status === 404) {
        setStale(true);
        setError(t("Struk atau periode berubah. Muat ulang daftar sebelum melanjutkan.", "Receipt or period changed. Reload the list."));
        return;
      }
      if (response.status === 400) {
        setPreview(undefined);
        setError(t("Periksa nilai HPP dan pastikan ada perubahan.", "Check the unit costs and enter a change."));
        return;
      }
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (data?.grossAfter == null || data.costAfter == null) throw Error();
      if (!preview) setPreview(data);
      else {
        toast.success(t("HPP struk tersimpan.", "Receipt costs saved."));
        done();
      }
    } catch {
      setUncertain(!!preview);
      setError(preview ? t("Hasil belum diketahui. Coba lagi dengan data yang sama atau periksa riwayat.",
        "Result unknown. Retry the same change or check history.") : t("Pratinjau gagal dimuat. Coba lagi.", "Could not load preview. Try again."));
    } finally {
      setSaving(false);
      lock.current = false;
    }
  }

  return <div className="flex min-h-0 min-w-0 flex-col">
    <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm">
      {ticket.closed ? <p role="status">{t("Bulan ini sudah dikunci. HPP hanya dapat dilihat.", "This period is closed. Costs are read-only.")}</p> :
        <p className="text-muted-foreground">{t("Gunakan biaya saat penjualan. Isi 0 hanya untuk barang tanpa biaya. Stok, kas, dan struk pelanggan tetap sama.",
          "Use the cost at sale time. Enter 0 only for no cost. Stock, cash and the customer's receipt stay unchanged.")}</p>}
      {ticket.items.map(item => <div key={item.id} className="space-y-1.5">
        <div className="flex justify-between gap-3">
          <span className="min-w-0 wrap-anywhere font-medium">{item.productName} × {item.qty}</span>
          <span className="bk-amount text-right wrap-anywhere">{item.costAmount == null ? "—" : fmt(item.costAmount)}</span>
        </div>
        {item.editable && !ticket.closed && <label className="block text-xs text-muted-foreground">
          {t("HPP per unit", "Cost per unit")}<span className="sr-only"> · {item.productName}</span>
          <Input className="mt-1 h-11 text-foreground" inputMode="decimal" disabled={frozen}
            placeholder={item.costAmount == null ? ticket.currencyCode : t("Kosongkan untuk mempertahankan", "Leave blank to keep")}
            maxLength={32} value={inputs[item.id] ?? ""}
            onChange={e => setInputs({ ...inputs, [item.id]: e.target.value })} />
        </label>}
      </div>)}
      {!ticket.closed && <label className="block font-medium">{t("Dasar perhitungan", "Cost evidence")}
        <Input className="mt-1 h-11" maxLength={500} value={reason} disabled={frozen}
          placeholder={t("Misalnya nota bahan 013", "For example, supply receipt 013")} onChange={e => setReason(e.target.value)} />
      </label>}
      <dl className="space-y-2 border-y border-dashed py-3" aria-live="polite">
        {values.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-2 last:font-semibold">
          <dt>{label}</dt><dd className="bk-amount wrap-anywhere">{fmt(value)}</dd>
        </div>)}
      </dl>
      {!!ticket.history.length && <div className="space-y-2">
        <h3 className="font-semibold">{t("Riwayat HPP", "Cost history")}</h3>
        {ticket.history.map((entry, i) => <div key={i} className="border-l-2 pl-3 text-sm">
          <p className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB</p>
          <p className="bk-amount wrap-anywhere">{fmt(entry.knownCost)} → {fmt(entry.costAfter)}</p>
          <p className="wrap-anywhere">{entry.reason}</p>
        </div>)}
      </div>}
    </div>
    <div className="border-t px-4 py-3">
      {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="min-h-11" disabled={saving} onClick={() => {
          if (preview && !stale && !uncertain) setPreview(undefined);
          else back();
        }}>{preview && !stale && !uncertain ? t("Ubah", "Edit") : t("Daftar struk", "Receipts")}</Button>
        {!ticket.closed && !stale && <Button className="min-h-11 flex-1" disabled={!valid || saving} onClick={submit}>
          {saving ? t("Memproses…", "Working…") : uncertain ? t("Coba lagi", "Retry") :
            preview ? t("Simpan HPP", "Save costs") : t("Tinjau perubahan", "Review changes")}
        </Button>}
      </div>
    </div>
  </div>;
}
