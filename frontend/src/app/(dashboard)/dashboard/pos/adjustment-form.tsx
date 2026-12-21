"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { jakartaDay } from "@/lib/jakarta-date";
import type { MinorAmount } from "@/lib/money";
import { methodLabel, minor, money, type Translate } from "./types";
import type { ReceiptDetail } from "./adjustment";

export type Draft = {
  mode: "correct" | "void" | "return"; paymentMethod?: string; cashAccountId?: string | null;
  cashReceived?: number; discount?: number; taxPercent?: number;
  items?: { id: string; unitPrice: number }[] | { id: string; qty: number; restock: boolean }[];
};

function decimal(value: MinorAmount, digits: number) {
  const raw = String(value).padStart(digits + 1, "0");
  return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
}

export function AdjustmentForm({ detail, mode, busy, t, review, cancel }: {
  detail: ReceiptDetail; mode: Draft["mode"]; busy: boolean; t: Translate; review: (input: Draft) => void; cancel: () => void;
}) {
  const { sale, returned } = detail;
  const returning = mode === "return";
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [damaged, setDamaged] = useState<Record<string, boolean>>({});
  const available = sale.items.map(line => ({
    ...line, left: line.qty - (returned.find(item => item.id === line.id)?.qty ?? 0),
  })).filter(line => line.left > 0);
  const selected = available.filter(({ id }) => quantities[id] && quantities[id] !== "0");
  const digits = sale.currencyMinorUnit ?? 0;
  const inputMode = digits ? "decimal" : "numeric";
  const [method, setMethod] = useState(sale.paymentMethod);
  const [account, setAccount] = useState(sale.cashAccountId ?? "");
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [discount, setDiscount] = useState(decimal(sale.discount, digits));
  const [tax, setTax] = useState(String(sale.taxPercent ?? ""));
  const [cash, setCash] = useState(sale.cashReceived === null ? "" : decimal(sale.cashReceived, digits));
  const items = sale.items.map(item => ({
    id: item.id, unitPrice: minor(prices[item.id] ?? decimal(item.unitPrice, digits), digits),
  }));
  const draft: Draft = mode === "void" ? { mode } : returning ? {
    mode, paymentMethod: method, cashAccountId: account || null,
    items: selected.map(({ id }) => ({ id, qty: minor(quantities[id], 0), restock: !damaged[id] })),
  } : {
    mode, items, paymentMethod: method, cashAccountId: account || null,
    discount: minor(discount || "0", digits), ...(tax && { taxPercent: minor(tax, 0) }),
    ...(method === "cash" && cash && { cashReceived: minor(cash, digits) }),
  };
  const valid = returning ? selected.length > 0 && selected.every(({ id, left }) => {
    const qty = minor(quantities[id], 0);
    return qty >= 1 && qty <= left;
  }) : mode === "void" || (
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
    </> : returning ? <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{t("Pilih barang dan jumlah", "Choose items and quantities")}</span>
        <Button variant="outline" onClick={() => setQuantities(Object.fromEntries(available.map(line => [line.id, String(line.left)])))}>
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
      <p className="text-muted-foreground">{t("Barang layak jual kembali ke stok jika stoknya dilacak. Refund tunai diambil dari sif aktif.",
        "Saleable items return to tracked stock. Cash refunds come from the active shift.")}</p>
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
    {mode !== "void" && <>
      <label className="grid gap-1">{returning ? t("Metode refund", "Refund method") : t("Metode pembayaran", "Payment method")}
        <select className="min-h-11 rounded-md border bg-card px-3 text-base" value={method}
          onChange={e => { setMethod(e.target.value); setAccount(""); setCash(""); }}>
          {["cash", "qris", "transfer", "debit_card", "credit_card", "ewallet"].map(key =>
            <option key={key} value={key}>{methodLabel(key, t)}</option>)}
        </select>
      </label>
      <CashAccountPicker direction={returning ? "outgoing" : "incoming"} currencyCode={sale.currencyCode!}
        date={jakartaDay.format(returning ? new Date() : new Date(sale.createdAt))}
        value={account} onChange={setAccount} disabled={busy} />
      {!returning && method === "cash" && <label className="grid gap-1">{t("Uang diterima", "Cash received")}
        <Input inputMode={inputMode} maxLength={24} placeholder={t("Uang pas", "Exact amount")}
          value={cash} onChange={e => setCash(e.target.value)} />
      </label>}
      {!valid && (!returning || selected.length > 0) && <p role="alert" className="text-destructive">
        {returning ? t("Periksa jumlah yang bisa diretur.", "Check eligible quantities.") : t("Periksa nominal dan pajak.", "Check amounts and tax.")}
      </p>}
    </>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="grow" onClick={cancel}>{t("Kembali", "Back")}</Button>
      <Button className="grow" disabled={!valid} onClick={() => review(draft)}>{t("Tinjau perubahan", "Review change")}</Button>
    </div>
  </fieldset>;
}
