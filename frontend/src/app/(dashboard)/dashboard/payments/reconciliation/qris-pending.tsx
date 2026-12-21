"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { QrCode } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import type { MinorAmount } from "@/lib/money";
import type { Filters } from "./ledger-filters";
import { base, money, pageSize, Pagination } from "./reconciliation";

type Unit = { currencyCode: string; currencyMinorUnit: number };
type QrisItem = Unit & {
  id: string; kind: "sale" | "refund"; date: string; ageDays: number; amount: MinorAmount;
  receiptNumber: string; accountId: string | null; account: string | null; closed: boolean;
};
type Totals = Unit & { gross: MinorAmount; refunded: MinorAmount; net: MinorAmount };
type Results = { rows: QrisItem[]; totals: Totals[]; total: number; page: number };
type FindEntry = (filters: Filters) => void;
export type QrisSnapshot = { pendingQris?: QrisItem[]; pendingQrisTotals?: Totals[] };

function Amounts({ totals }: { totals: Totals[] }) {
  const locale = useLocale();
  const id = locale === "id";
  return <div className="grid gap-2 sm:grid-cols-2">
    {totals.map(row => <dl key={row.currencyCode} className="min-w-0 rounded-lg bg-secondary/60 p-3">
      <div className="flex flex-wrap justify-between gap-x-2">
        <dt>{id ? "Penjualan" : "Sales"} · {row.currencyCode}</dt>
        <dd className="bk-amount">{money(row.gross, row, locale)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-2">
        <dt>Refund</dt>
        <dd className="bk-amount">{money(row.refunded, row, locale)}</dd>
      </div>
      <div className="mt-2 flex flex-wrap justify-between gap-x-2 border-t border-dashed pt-2 font-semibold">
        <dt>{id ? "Neto sebelum biaya" : "Net before fees"}</dt>
        <dd className="bk-amount">{money(row.net, row, locale)}</dd>
      </div>
    </dl>)}
  </div>;
}

function Items({ rows, find }: { rows: QrisItem[]; find?: FindEntry }) {
  const locale = useLocale();
  const id = locale === "id";
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const offset = (day: string, days: number) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
  return <ul className="divide-y divide-dashed">
    {rows.map(item => <li key={item.kind + item.id} className="grid min-w-0 gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap justify-between gap-x-2 font-medium">
          <span className="bk-code">{item.receiptNumber}</span>
          <span className="bk-amount">{item.kind === "refund" && "−"}{money(item.amount, item, locale)}</span>
        </div>
        <p>{item.kind === "refund" ? "Refund #" + item.id.slice(-8) : id ? "Penjualan" : "Sale"}
          {" · "}{item.account ?? (id ? "Tanpa rekening" : "Unassigned")}</p>
        <p className="text-xs text-muted-foreground">
          <time dateTime={item.date}>{dates.format(new Date(item.date))} WIB</time>
          {" · "}{item.ageDays}{id ? " hari" : item.ageDays === 1 ? " day" : " days"}
          {item.closed && (id ? " · Periode terkunci" : " · Closed period")}
        </p>
      </div>
      {find && <Button type="button" size="sm" variant="outline" className="min-h-11 self-center" onClick={() => find({
        ...(item.accountId && { accountId: item.accountId }),
        ...(item.kind === "sale" && { direction: "incoming" }),
        from: offset(item.date, item.kind === "refund" ? -3 : 0), to: offset(item.date, 31),
      })}>{id ? "Cari mutasi" : "Find entries"}</Button>}
    </li>)}
  </ul>;
}

export function QrisPending({ revision, initialOpen, find }: {
  revision: number; initialOpen: boolean; find: FindEntry;
}) {
  const id = useLocale() === "id";
  const [open, setOpen] = useState(initialOpen);
  const title = id ? "Dana QRIS belum cair" : "Pending QRIS settlements";
  return <div className="space-y-2 scroll-mt-20" id="qris-pending">
    <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
      <QrCode aria-hidden />{title}
    </Button>
    {open && <section aria-label={title} className="bk-paper min-w-0 space-y-3 p-4 text-sm wrap-anywhere">
      <PendingList key={revision} find={find} />
    </section>}
  </div>;
}

function PendingList({ find }: { find: FindEntry }) {
  const id = useLocale() === "id";
  const ledger = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<Results | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const path = base + "/qris-pending?page=" + page + "&pageSize=" + pageSize;
      const res = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
      if (!res.ok) throw Error();
      const { data } = await res.json();
      if (data?.page !== page || !Array.isArray(data.rows) || !Array.isArray(data.totals) || !Number.isInteger(data.total)) throw Error();
      if (!controller.signal.aborted) setResult(data);
    }
    void load().catch(() => { if (!controller.signal.aborted) setResult("error"); });
    return () => controller.abort();
  }, [page, retry]);
  if (result === "error") return <p role="alert">{ledger("loadError")}{" "}
    <Button type="button" variant="outline" size="sm" onClick={() => { setResult(null); setRetry(n => n + 1); }}>
      {common("refresh")}
    </Button>
  </p>;
  if (result?.page !== page) return <p role="status">{ledger("loading")}</p>;
  if (!result.total) return <p role="status">{id ? "Semua transaksi QRIS sudah dicocokkan." : "All QRIS entries are matched."}</p>;
  return <>
    <h3 className="font-semibold">{id ? "Belum dicocokkan di semua rekening" : "Unmatched across all accounts"} ({result.total})</h3>
    <Amounts totals={result.totals} />
    <p className="text-muted-foreground">{id
      ? "Periksa mutasi bank untuk memastikan dana sudah masuk. Di QRIS massal, pilih struk dan refund dari hari pencairan atau 31 hari sebelumnya."
      : "Check the bank statement to confirm the deposit. Bulk QRIS accepts receipts and refunds from the deposit day or the preceding 31 days."}</p>
    {result.rows.some(item => item.closed) && <p>{id
      ? "Untuk periode terkunci, hanya struk dan refund di daftar tertunda pada arsip tutup buku terakhir yang bisa dicocokkan."
      : "For closed periods, only receipts and refunds listed as pending in the latest closing archive can be matched."}</p>}
    <Items rows={result.rows} find={find} />
    <Pagination total={result.total} page={page} onPage={setPage} />
  </>;
}

export function ClosingQris({ data, close }: { data: QrisSnapshot; close?: () => void }) {
  const id = useLocale() === "id";
  const [page, setPage] = useState(1);
  const rows = data.pendingQris;
  if (!rows?.length) return null;
  const title = id ? "Dana QRIS belum cair" : "Pending QRIS settlements";
  return <section aria-label={title} className="space-y-2 rounded-lg border border-amber-400/60 p-3 wrap-anywhere">
    <h3 className="font-semibold">{title}</h3>
    <p>{close ? (id ? "Periksa struk dan refund sebelum tutup buku. QRIS massal menerima pencairan hingga 31 hari setelah transaksi."
      : "Check receipts and refunds before closing. Bulk QRIS accepts deposits up to 31 days after each transaction.") :
      (id ? "Daftar saat tutup buku. Pencairan berikutnya tidak mengubah arsip ini."
        : "Snapshot at closing. Later settlements leave this archive unchanged.")}</p>
    {data.pendingQrisTotals && <Amounts totals={data.pendingQrisTotals} />}
    <details>
      <summary className="cursor-pointer py-3 font-medium">{id ? "Rincian QRIS" : "QRIS details"} ({rows.length})</summary>
      <Items rows={rows.slice((page - 1) * pageSize, page * pageSize)} />
      <Pagination total={rows.length} page={page} onPage={setPage} />
    </details>
    {close && <Link className="inline-flex min-h-11 items-center font-medium underline" onClick={close}
      href="/dashboard/payments/reconciliation?review=qris#qris-pending">
      {id ? "Periksa pencairan QRIS" : "Review QRIS settlements"}
    </Link>}
  </section>;
}
