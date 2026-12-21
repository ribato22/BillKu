"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { liveQuery, type Subscription } from "dexie";
import { useLocale, useTranslations } from "next-intl";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useSync } from "@/components/sync-provider";
import { useBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getBusinessDb, type Product } from "@/lib/db";
import { productService } from "@/lib/db/products";
import { refreshProducts } from "@/lib/db/remote-cache";
import { formatMoney, toMinorUnits } from "@/lib/money";
import { CostReview } from "./cost-review";

export function MissingProductCosts() {
  const t = useTranslations("products");
  const id = useLocale() === "id";
  const conflict = useSearchParams().get("conflict");
  const { isOnline } = useSync();
  const [products, setProducts] = useState<Product[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const currency = useBusinessCurrency(retry);
  const [search, setSearch] = useState("");

  useEffect(() => {
    let active = true;
    let subscription: Subscription | undefined;
    async function load() {
      const db = getBusinessDb();
      await refreshProducts(isOnline);
      if (!active) return;
      subscription = liveQuery(() => db.products.orderBy("name").toArray()).subscribe({
        next: products => { setProducts(products); setFailed(false); },
        error: () => setFailed(true),
      });
    }
    void load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; subscription?.unsubscribe(); };
  }, [isOnline, retry]);

  const needsCost = (product: Product) => product.trackStock && (product.currentStock ?? 0) > 0
    && (product.unitCost == null || product.unitCostCurrencyCode !== currency?.code);
  const review = (products ?? []).filter(product => product.costConflict || needsCost(product));
  const conflictCount = review.filter(product => product.costConflict).length;
  const missingCount = review.filter(needsCost).length;
  const query = search.trim().toLowerCase();
  const visible = conflict ? review.filter(product => product.costConflict?.id === conflict) :
    review.filter(product => [product.name, product.sku, product.description]
    .some(field => field?.toLowerCase().includes(query)));
  const pending = products?.some(product => product.syncStatus !== "synced");

  return <section className="max-w-3xl space-y-4">
    <Link href={conflict ? "/dashboard" : "/dashboard/reports/balance-sheet"}
      className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-primary underline-offset-4 hover:underline">
      <ArrowLeft className="size-4" aria-hidden />
      {conflict ? (id ? "Kembali ke Ringkasan" : "Back to overview") : t("backToBalanceSheet")}
    </Link>
    <h1 className="text-2xl font-bold tracking-tight">
      {conflict ? (id ? "Tinjau HPP produk" : "Review product cost") : t("costReviewTitle")}
    </h1>
    {failed || (products !== null && !currency) ? <div role="status" className="space-y-2">
      <p>{t(failed ? "loadError" : "costCurrencyUnavailable")}</p>
      <Button variant="outline" onClick={() => setRetry(value => value + 1)}>{t("retryCosts")}</Button>
    </div> : products === null || !currency ? <Loader2 className="size-5 animate-spin" aria-label={t("loadingCosts")} /> : <>
      {conflict ? !visible.length && <p role="status" className="text-sm">
        {id ? "Usulan ini sudah tidak menunggu tinjauan di perangkat ini." : "This proposal no longer needs review on this device."}
      </p> : <>
        {conflictCount > 0 && <p role="status" className="text-sm">
          {id ? `HPP untuk ${conflictCount} produk perlu ditinjau.` : `Product costs to review · ${conflictCount}`}
        </p>}
        {(!conflictCount || missingCount > 0) && <p role="status" className="text-sm text-muted-foreground">
          {t(!isOnline && !missingCount ? "noCachedMissingCosts" : "costReviewCount", { count: missingCount, currency: currency.code })}
        </p>}
      </>}
      {!isOnline && review.length > 0 && <p className="text-sm">{t("costReviewOffline")}</p>}
      {pending && <p className="text-sm">{t("costReviewPending")}</p>}
      {(conflict ? visible.length : review.length) > 0 && <>
        {!conflict && <Input type="search" aria-label={t("searchPlaceholder")} placeholder={t("searchPlaceholder")}
          value={search} onChange={event => setSearch(event.target.value)} />}
        {visible.length ? <ul className="divide-y rounded-lg border bg-card">
          {visible.map(product => <li key={product.id} className="space-y-2 p-4">
            <p className="break-words font-medium">{product.name}{product.archivedAt && <span className="ml-2 text-xs text-muted-foreground">{t("archived")}</span>}</p>
            <p className="text-sm text-muted-foreground">{t("stockOnHand", { count: product.currentStock!, unit: product.unit })}</p>
            {needsCost(product) && product.unitCost != null && product.unitCostCurrencyCode && <p className="text-sm text-muted-foreground">
              {t("oldUnitCost", { amount: formatMoney(product.unitCost, product.unitCostCurrencyCode), currency: currency.code })}
            </p>}
            {product.costConflict ? <CostReview key={product.costConflict.id} product={product} /> :
              <CostEditor key={currency.code} product={product} currency={currency} />}
          </li>)}
        </ul> : <p>{t("noMatchingCosts")}</p>}
      </>}
      {conflict && review.length > visible.length && <Link href="/dashboard/products?filter=missing-cost"
        className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline underline-offset-4">
        {id ? "Lihat semua HPP yang perlu diperiksa" : "See all costs that need review"}
      </Link>}
    </>}
  </section>;
}

function CostEditor({ product, currency }: { product: Product; currency: InvoiceCurrency }) {
  const t = useTranslations("products");
  const common = useTranslations("common");
  const [value, setValue] = useState("");
  const [costVersion] = useState(product.costVersion);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const fieldId = "cost-" + product.id;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const amount = toMinorUnits(value.trim().replace(",", "."), currency.minorUnit);
    if (!Number.isSafeInteger(amount)) { setError(t("invalidUnitCost", { currency: currency.code })); return; }
    setSaving(true);
    try {
      const updated = await productService.update(product.id!, { unitCost: amount, unitCostCurrencyCode: currency.code }, costVersion);
      if (!updated) setError(t("saveError"));
    } catch { setError(t("saveError")); }
    finally { setSaving(false); }
  }

  return <form onSubmit={save} className="space-y-1">
    <label className="text-sm" htmlFor={fieldId}>{t("unitCost")} ({currency.code})</label>
    <div className="flex flex-wrap gap-2">
      <Input id={fieldId} inputMode="decimal" required disabled={saving} value={value} className="w-36"
        aria-invalid={Boolean(error)} onChange={event => { setValue(event.target.value); setError(""); }} />
      <Button type="submit" disabled={saving}>{common("save")}</Button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </form>;
}
