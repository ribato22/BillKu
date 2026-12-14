"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Plus, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { getServerProducts, type ServerProduct } from "@/lib/db/remote-cache";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, toMinorUnits } from "@/lib/money";
import type { SubmitOrder } from "./order";

type Line = { product: ServerProduct; qty: string; price: string };

export function CreatePurchase({ businessId, submit, close, saving, error }: {
  businessId: string; submit: SubmitOrder; close: () => void; saving: boolean; error: string;
}) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const [catalog, setCatalog] = useState<{ products: ServerProduct[]; currency: InvoiceCurrency }>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [vendor, setVendor] = useState("");
  const [date, setDate] = useState(() => jakartaDay.format(new Date()));
  const [expected, setExpected] = useState("");
  const [terms, setTerms] = useState<"cash" | "credit">("credit");
  const [due, setDue] = useState("");
  const [search, setSearch] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);

  useEffect(() => {
    const control = new AbortController();
    Promise.all([getServerProducts(control.signal), getBusinessCurrency(businessId, control.signal)])
      .then(([products, currency]) => {
        if (!control.signal.aborted) setCatalog({ products: products.filter(product => product.trackStock), currency });
      }).catch(() => { if (!control.signal.aborted) setFailed(true); });
    return () => control.abort();
  }, [businessId, revision]);

  const matches = catalog?.products.filter(product => !lines.some(line => line.product.id === product.id)
    && product.name.toLowerCase().includes(search.trim().toLowerCase()));
  const currency = catalog?.currency;
  const items = lines.map(({ product, qty, price }) => ({
    productId: product.id, expectedStockProductId: product.id, description: product.name, qty: Number(qty),
    unitPrice: toMinorUnits(price.trim().replace(",", "."), currency?.minorUnit ?? 0),
  }));
  const amounts = items.map(item => Number.isInteger(item.qty) && item.qty > 0 && item.qty <= 2147483647
    && Number.isSafeInteger(item.unitPrice) ? BigInt(item.qty) * BigInt(item.unitPrice) : null);
  const total = amounts.reduce<bigint>((sum, amount) => sum + (amount ?? BigInt(0)), BigInt(0));
  const validLines = !!items.length && !amounts.includes(null) && total <= BigInt("9223372036854775807");
  const validDue = terms === "cash" || !due || due >= date;
  const ready = !!currency && !!vendor.trim() && !!date && (!expected || expected >= date) && validDue && validLines;

  function add(product: ServerProduct) {
    const cost = product.unitCost;
    const digits = currency?.minorUnit ?? 0;
    const raw = String(cost).padStart(digits + 1, "0");
    const sameCurrency = currency && product.unitCostCurrencyCode === currency.code && Number.isSafeInteger(cost);
    const price = sameCurrency ? (digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw) : "";
    setLines(rows => [...rows, { product, price, qty: "1" }]);
    setSearch("");
    setBrowsing(false);
  }

  function update(id: string, field: "price" | "qty", value: string) {
    setLines(rows => rows.map(line => line.product.id === id ? { ...line, [field]: value } : line));
  }

  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle>{t("new")}</DialogTitle>
      <DialogDescription>{t("createHint")}</DialogDescription>
    </DialogHeader>
    <div className="min-h-0 overflow-y-auto px-5 py-4">
      {failed ? <div role="alert" className="space-y-3"><p>{t("loadError")}</p>
        <Button variant="outline" onClick={() => { setFailed(false); setRevision(n => n + 1); }}>{common("tryAgain")}</Button>
      </div> : !catalog ? <p role="status">{common("loading")}</p> : !catalog.products.length ?
        <div className="space-y-3"><p>{t("noProducts")}</p>
          <Button asChild variant="outline"><Link href="/dashboard/products">{t("catalog")}</Link></Button>
        </div> :
        <fieldset className="min-w-0 space-y-4 text-sm" disabled={saving}>
          <label className="block space-y-1.5"><span>{t("vendor")}</span>
            <Input className="h-11" value={vendor} maxLength={150} onChange={e => setVendor(e.target.value)} required />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="min-w-0 space-y-1.5"><span>{t("orderDate")}</span>
              <Input className="h-11" type="date" required value={date} onChange={e => setDate(e.target.value)} />
            </label>
            <label className="min-w-0 space-y-1.5"><span>{t("expectedDate")}</span>
              <Input className="h-11" type="date" min={date} value={expected} onChange={e => setExpected(e.target.value)} />
            </label>
          </div>
          {expected && expected < date && <p role="alert" className="text-destructive">{t("invalidDate")}</p>}
          <fieldset className="space-y-2">
            <legend className="font-medium">{t("terms")}</legend>
            <div className="grid grid-cols-2 gap-2">
              {(["credit", "cash"] as const).map(term => <label key={term}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 has-checked:border-primary has-checked:bg-primary/5">
                <input type="radio" name="terms" value={term} checked={terms === term}
                  className="size-4 accent-primary" onChange={() => setTerms(term)} />
                {t(term)}
              </label>)}
            </div>
            <p className="text-muted-foreground">{t(terms === "credit" ? "creditHint" : "cashHint")}</p>
            {terms === "credit" && <label className="block space-y-1.5"><span>{t("dueDate")}</span>
              <Input className="h-11" type="date" min={date} value={due} onChange={event => setDue(event.target.value)} />
            </label>}
            {!validDue && <p role="alert" className="text-destructive">{t("invalidDue")}</p>}
          </fieldset>
          {lines.map(({ product, price, qty }, index) => <div key={product.id} className="space-y-2 rounded-lg border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="break-words font-medium">{product.name}</p>
              <Button variant="ghost" size="icon" aria-label={t("remove", { name: product.name })}
                onClick={() => setLines(lines.filter(line => line.product.id !== product.id))}><Trash2 /></Button>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] gap-3">
              <label className="min-w-0 space-y-1.5"><span>{common("quantity")}</span>
                <Input className="h-11" type="number" inputMode="numeric" min={1} step={1} value={qty}
                  onChange={e => update(product.id, "qty", e.target.value)} />
              </label>
              <label className="min-w-0 space-y-1.5"><span>{t("unitPrice", { code: catalog.currency.code })}</span>
                <Input className="h-11" inputMode={catalog.currency.minorUnit ? "decimal" : "numeric"}
                  value={price} onChange={e => update(product.id, "price", e.target.value)} />
              </label>
            </div>
            {amounts[index] != null &&
              <p className="break-all text-right tabular-nums">{formatMoney(String(amounts[index]), catalog.currency.code, catalog.currency.minorUnit)}</p>}
          </div>)}
          {lines.length < 100 && <label className="relative block">
            <Search className="absolute top-3.5 left-3 size-4 text-muted-foreground" />
            <Input type="search" className="h-11 pl-9" aria-label={t("search")} placeholder={t("search")}
              value={search} onFocus={() => setBrowsing(true)} onChange={e => { setSearch(e.target.value); setBrowsing(true); }} />
          </label>}
          {browsing && <div className="max-h-48 divide-y overflow-y-auto rounded-lg border">
            {matches?.length ? matches.map(product => <button key={product.id} type="button" onClick={() => add(product)}
              className="flex min-h-12 w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted focus-visible:bg-muted">
              <span className="break-words">{product.name} <span className="text-muted-foreground">· {product.currentStock} {product.unit}</span></span>
              <Plus className="size-4 shrink-0" />
            </button>) : <p className="p-3 text-muted-foreground">{t("noMatches")}</p>}
          </div>}
          {!!lines.length && !validLines && <p className="text-muted-foreground">{t("invalidLines", { digits: catalog.currency.minorUnit })}</p>}
        </fieldset>}
    </div>
    <div className="space-y-3 border-t p-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {currency && <p className="flex flex-wrap justify-between gap-1 font-semibold">{common("total")}
        <span className="break-all tabular-nums">{validLines ? formatMoney(String(total), currency.code, currency.minorUnit) : "—"}</span>
      </p>}
      <DialogFooter className="grid grid-cols-[auto_1fr] gap-2 sm:flex">
        <Button className="h-11" disabled={saving} variant="outline" onClick={close}>{common("cancel")}</Button>
        <Button className="h-11" disabled={!ready || saving} onClick={() => submit({
          label: vendor.trim(), body: { requestId: generateId(), currencyCode: currency?.code, vendorName: vendor.trim(),
            orderDate: date, expectedDate: expected || undefined, paymentTerms: terms,
            dueDate: terms === "credit" && due ? due : undefined, items },
        })}>{saving ? common("loading") : t("saveOrder")}</Button>
      </DialogFooter>
    </div>
  </>;
}
