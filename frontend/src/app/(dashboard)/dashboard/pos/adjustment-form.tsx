"use client";

import { useState, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { jakartaDay } from "@/lib/jakarta-date";
import type { MinorAmount } from "@/lib/money";
import { methodLabel, minor, money, type Translate } from "./types";
import type { ReceiptDetail } from "./adjustment";

export type Draft = {
  mode: "correct" | "void" | "return" | "reviseReturn" | "cancelReturn";
  returnId?: string; paymentMethod?: string; cashAccountId?: string | null;
  cashReceived?: number; discount?: number; taxPercent?: number;
  items?: { id: string; unitPrice: number }[] | { id: string; qty: number; restock: boolean }[];
};

function decimal(value: MinorAmount, digits: number) {
  const raw = String(value).padStart(digits + 1, "0");
  return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
}

export function AdjustmentForm({ detail, mode, busy, t, review, cancel, owner, methodRef, onSelectAll }: {
  detail: ReceiptDetail; mode: Draft["mode"]; busy: boolean; t: Translate; review: (input: Draft) => void; cancel: () => void;
  owner: boolean;
  methodRef: Ref<HTMLSelectElement>; onSelectAll: () => void;
}) {
  const { sale, returned, latestReturn } = detail;
  const revising = mode === "reviseReturn";
  const returning = mode === "return" || revising;
  const original = revising && latestReturn ? latestReturn.items : [];
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries(original.map(line => [line.id, String(line.qty)])));
  const [damaged, setDamaged] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(original.map(line => [line.id, !line.restock])));
  // A revision replaces the latest return. Earlier returns still consume their quantities.
  const available = sale.items.map(line => ({
    ...line, left: line.qty - (returned.find(item => item.id === line.id)?.qty ?? 0)
      + (original.find(item => item.id === line.id)?.qty ?? 0),
  })).filter(line => line.left > 0);
  const selected = available.filter(({ id }) => quantities[id] && quantities[id] !== "0");
  const returnItems = selected.map(({ id }) => ({ id, qty: minor(quantities[id], 0), restock: !damaged[id] }));
  const unchanged = revising && returnItems.length === original.length && returnItems.every(({ id, qty, restock }) =>
    original.some(line => line.id === id && line.qty === qty && line.restock === restock));
  const digits = sale.currencyMinorUnit ?? 0;
  const inputMode = digits ? "decimal" : "numeric";
  const [method, setMethod] = useState(sale.paymentMethod);
  const [account, setAccount] = useState(owner ? sale.cashAccountId ?? "" : "");
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [discount, setDiscount] = useState(decimal(sale.discount, digits));
  const [tax, setTax] = useState(String(sale.taxPercent ?? ""));
  const [cash, setCash] = useState(sale.cashReceived === null ? "" : decimal(sale.cashReceived, digits));
  const items = sale.items.map(item => ({
    id: item.id, unitPrice: minor(prices[item.id] ?? decimal(item.unitPrice, digits), digits),
  }));
  const drawer = method === "cash" && (returning ? detail.refundDrawerAccountId : detail.saleDrawerAccountId);
  const cashAccountId = owner ? drawer || account || null : null;
  const draft: Draft = { mode };
  if (mode === "cancelReturn" || revising) draft.returnId = latestReturn?.id;
  if (returning) draft.items = returnItems;
  if (mode === "return" || mode === "correct") {
    draft.paymentMethod = method;
    draft.cashAccountId = cashAccountId;
  }
  if (mode === "correct") {
    draft.items = items;
    draft.discount = minor(discount || "0", digits);
    if (tax) draft.taxPercent = minor(tax, 0);
    if (method === "cash" && cash) draft.cashReceived = minor(cash, digits);
  }
  const editable = !!latestReturn && !latestReturn.closed && !latestReturn.matched;
  const valid = mode === "cancelReturn" ? editable : returning ? (!revising || editable) &&
    selected.length > 0 && returnItems.every(({ qty }, i) => qty >= 1 && qty <= selected[i].left) : mode === "void" || (
    items.every(row => Number.isSafeInteger(row.unitPrice)) && Number.isSafeInteger(draft.discount) &&
    (draft.taxPercent == null || draft.taxPercent <= 100) &&
    (draft.cashReceived == null || Number.isSafeInteger(draft.cashReceived))
  );
  return <fieldset disabled={busy} className="min-w-0 space-y-4">
    {mode === "void" ? <>
      <p className="font-medium">{t("Batalkan penjualan", "Void sale")} · {money(sale, sale.total)}</p>
      <p>{t("Stok yang terpotong akan kembali. Penjualan dan HPP akan dikeluarkan dari laporan. Tindakan ini tidak dapat dibatalkan.",
        "Tracked stock will be restored. Sales and costs will be removed from reports. This cannot be undone.")}</p>
      <p>{t("Gunakan hanya untuk transaksi yang salah atau ganda.", "Use only for an incorrect or duplicate sale.")}</p>
    </> : mode === "cancelReturn" ? <>
      <p>{t("Retur terakhir dan catatan refund akan dibatalkan. Stok yang sempat dikembalikan akan dikurangi lagi.",
        "The latest return and its refund will be cancelled. Previously restocked items will be deducted again.")}</p>
    </> : returning ? <>
      {revising && <p>{t("Ubah jumlah atau kondisi barang pada retur terakhir. Isi 0 untuk menghapus satu baris.",
        "Edit quantities or conditions on the latest return. Enter 0 to remove a line.")}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{t("Pilih barang dan jumlah", "Choose items and quantities")}</span>
        <Button variant="outline" onClick={() => {
          onSelectAll();
          setQuantities(Object.fromEntries(available.map(line => [line.id, String(line.left)])));
        }}>
          {t("Retur semua", "Return all")}
        </Button>
      </div>
      <div className="divide-y divide-dashed">
        {available.map(({ id, productName, left }) => {
          const qty = minor(quantities[id] || "0", 0);
          return <div className="space-y-2 py-3" key={id}>
            <label className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2">
              <span className="font-medium">{productName}
                <small className="block font-normal">{t("Bisa diretur", "Eligible")} · {left}</small>
              </span>
              <Input aria-label={t("Jumlah retur ", "Return quantity ") + productName} placeholder="0"
                inputMode="numeric" maxLength={10} aria-invalid={!(qty >= 0 && qty <= left)}
                value={quantities[id] ?? ""} onChange={e => setQuantities({ ...quantities, [id]: e.target.value })} />
            </label>
            {qty > 0 && <select className="min-h-11 w-full truncate rounded-md border bg-card px-2 text-base"
              aria-label={t("Kondisi ", "Condition ") + productName}
              value={damaged[id] ? "damaged" : "saleable"}
              onChange={e => setDamaged({ ...damaged, [id]: e.target.value === "damaged" })}>
              <option value="saleable">{t("Layak jual", "Saleable")}</option>
              <option value="damaged">{t("Rusak · tidak masuk stok", "Damaged · do not restock")}</option>
            </select>}
          </div>;
        })}
      </div>
      {!revising && <p className="text-muted-foreground">{t("Barang layak jual kembali ke stok jika stoknya dilacak. Refund tunai diambil dari sif aktif.",
        "Saleable items return to tracked stock. Cash refunds come from the active shift.")}</p>}
    </> : <>
      <div className="space-y-2">
        {sale.items.map((line, index) => <label key={line.id} className="grid grid-cols-[minmax(0,1fr)_7rem] items-center gap-2">
          <span>{line.qty} × {line.productName}
            {BigInt(line.discount) > 0 && <small className="block">− {money(sale, line.discount)}</small>}
          </span>
          <Input aria-label={t("Harga satuan ", "Unit price ") + line.productName} inputMode={inputMode}
            maxLength={24} value={prices[line.id] ?? decimal(line.unitPrice, digits)}
            aria-invalid={!Number.isSafeInteger(items[index].unitPrice)}
            onChange={e => setPrices({ ...prices, [line.id]: e.target.value })} />
        </label>)}
      </div>
      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-2">
        <label className="grid gap-1">{t("Diskon transaksi", "Cart discount")}
          <Input inputMode={inputMode} maxLength={24} value={discount} onChange={e => setDiscount(e.target.value)} />
        </label>
        <label className="grid gap-1">{t("Pajak (%)", "Tax (%)")}
          <Input inputMode="numeric" maxLength={3} value={tax} onChange={e => setTax(e.target.value)} />
        </label>
      </div>
    </>}
    {(mode === "correct" || mode === "return") && <>
      <label className="grid gap-1">{returning ? t("Metode refund", "Refund method") : t("Metode pembayaran", "Payment method")}
        <select ref={methodRef} className="min-h-11 rounded-md border bg-card px-3 text-base" value={method}
          onChange={e => { setMethod(e.target.value); setAccount(""); setCash(""); }}>
          {["cash", "qris", "transfer", "debit_card", "credit_card", "ewallet"].map(key =>
            <option key={key} value={key}>{methodLabel(key, t)}</option>)}
        </select>
      </label>
      {owner && (drawer ? <p>{returning
        ? t("Refund tunai memakai akun laci sif aktif.", "Cash refunds use the active shift’s drawer account.")
        : t("Pembayaran tunai memakai akun laci sif asal.", "Cash payments use the original shift’s drawer account.")}</p>
        : <CashAccountPicker direction={returning ? "outgoing" : "incoming"} currencyCode={sale.currencyCode!}
        date={jakartaDay.format(returning ? new Date() : new Date(sale.createdAt))}
        value={account} onChange={setAccount} disabled={busy} />)}
      {!returning && method === "cash" && <label className="grid gap-1">{t("Uang diterima", "Cash received")}
        <Input inputMode={inputMode} maxLength={24} placeholder={t("Uang pas", "Exact amount")}
          value={cash} onChange={e => setCash(e.target.value)} />
      </label>}
    </>}
    {(revising || mode === "cancelReturn") && latestReturn && <div className="space-y-1 bg-secondary p-3">
      <p className="font-medium">{t("Refund awal", "Original refund")} · {money(sale, latestReturn.total)} · {methodLabel(latestReturn.paymentMethod, t)}</p>
      <p>{latestReturn.paymentMethod === "cash"
        ? t("Perubahan dicatat pada sif refund semula.", "The change applies to the original refund shift.")
        : t("Metode dan rekening refund tetap sama.", "The refund method and account stay the same.")}</p>
    </div>}
    {!valid && (!returning || selected.length > 0) && <p role="alert" className="text-destructive">
      {returning ? t("Periksa jumlah yang bisa diretur.", "Check eligible quantities.") : t("Periksa nominal dan pajak.", "Check amounts and tax.")}
    </p>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="grow" onClick={cancel}>{t("Kembali", "Back")}</Button>
      <Button className="grow" disabled={!valid || unchanged} onClick={() => review(draft)}>{t("Tinjau perubahan", "Review change")}</Button>
    </div>
  </fieldset>;
}
