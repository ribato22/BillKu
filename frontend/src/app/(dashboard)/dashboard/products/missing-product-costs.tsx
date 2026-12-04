"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { liveQuery, type Subscription } from "dexie";
import { useTranslations } from "next-intl";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { useBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getBusinessDb, type Product } from "@/lib/db";
import { productService } from "@/lib/db/products";
import { refreshProducts } from "@/lib/db/remote-cache";
import { formatMoney, toMinorUnits } from "@/lib/money";

export function MissingProductCosts() {
  const t = useTranslations("products");
  const { role } = useAuth();
  const { isOnline } = useSync();
  const [products, setProducts] = useState<Product[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const currency = useBusinessCurrency(retry);
  const [search, setSearch] = useState("");

  useEffect(() => {
    let active = true;
    let subscription: Subscription | undefined;
    setFailed(false);
    async function load() {
      const db = getBusinessDb();
      await refreshProducts(true);
      if (!active) return;
      subscription = liveQuery(() => db.products.orderBy("name").toArray()).subscribe({
        next: setProducts,
        error: () => setFailed(true),
      });
    }
    void load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; subscription?.unsubscribe(); };
  }, [isOnline, retry]);

  const missing = (products ?? []).filter(product => product.trackStock && (product.currentStock ?? 0) > 0
    && (product.unitCost == null || product.unitCostCurrencyCode !== currency?.code));
  const query = search.trim().toLowerCase();
  const visible = missing.filter(product => [product.name, product.sku, product.description]
    .some(field => field?.toLowerCase().includes(query)));
  const pending = products?.some(product => product.syncStatus !== "synced");

  return <section className="max-w-3xl space-y-4">
    <Link href={role === "owner" ? "/dashboard/reports/balance-sheet" : "/dashboard/products"}
      className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-primary underline-offset-4 hover:underline">
      <ArrowLeft className="size-4" aria-hidden />{t(role === "owner" ? "backToBalanceSheet" : "backToProducts")}
    </Link>
    <h1 className="text-2xl font-bold tracking-tight">{t("costReviewTitle")}</h1>
    {failed || (products !== null && !currency) ? <div role="status" className="space-y-2">
      <p>{t(failed ? "loadError" : "costCurrencyUnavailable")}</p>
      <Button variant="outline" onClick={() => setRetry(value => value + 1)}>{t("retryCosts")}</Button>
    </div> : products === null || !currency ? <Loader2 className="size-5 animate-spin" aria-label={t("loadingCosts")} /> : <>
      <p role="status" className="text-sm text-muted-foreground">
        {t(!isOnline && !missing.length ? "noCachedMissingCosts" : "costReviewCount", { count: missing.length, currency: currency.code })}
      </p>
      {!isOnline && missing.length > 0 && <p className="text-sm">{t("costReviewOffline")}</p>}
      {pending && <p className="text-sm">{t("costReviewPending")}</p>}
      {missing.length > 0 && <>
        <Input type="search" aria-label={t("searchPlaceholder")} placeholder={t("searchPlaceholder")}
          value={search} onChange={event => setSearch(event.target.value)} />
        {visible.length ? <ul className="divide-y rounded-lg border bg-card">
          {visible.map(product => <li key={product.id} className="space-y-2 p-4">
            <p className="break-words font-medium">{product.name}</p>
            <p className="text-sm text-muted-foreground">{t("stockOnHand", { count: product.currentStock!, unit: product.unit })}</p>
            {product.unitCost != null && product.unitCostCurrencyCode && <p className="text-sm text-muted-foreground">
              {t("oldUnitCost", { amount: formatMoney(product.unitCost, product.unitCostCurrencyCode), currency: currency.code })}
            </p>}
            {(role === "owner" || role === "admin") && <CostEditor key={currency.code} product={product} currency={currency} />}
          </li>)}
        </ul> : <p>{t("noMatchingCosts")}</p>}
      </>}
    </>}
  </section>;
}

function CostEditor({ product, currency }: { product: Product; currency: InvoiceCurrency }) {
  const t = useTranslations("products");
  const common = useTranslations("common");
  const [value, setValue] = useState("");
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
      const updated = await productService.update(product.id!, { unitCost: amount, unitCostCurrencyCode: currency.code });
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
