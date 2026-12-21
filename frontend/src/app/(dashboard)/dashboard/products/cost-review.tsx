import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { useSync } from "@/components/sync-provider";
import { getBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { getBusinessDb, type Product } from "@/lib/db";
import { productService } from "@/lib/db/products";
import { refreshProducts } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";

type Snapshot = {
  product: Product;
  proposal: NonNullable<Product["costConflict"]>;
  version: string;
  currency: InvoiceCurrency;
};

function useCopy() {
  const locale = useLocale();
  return (id: string, en: string) => locale === "id" ? id : en;
}

function CostImpact({ product, proposal, currency }: Snapshot) {
  const t = useCopy();
  const currentCode = product.unitCostCurrencyCode;
  const nextCode = proposal.unitCostCurrencyCode;
  const stock = BigInt(product.currentStock!);
  // The carrying value can differ from quantity × rounded weighted cost.
  const current = product.unitCost == null ? null : product.stockValue != null
    ? BigInt(product.stockValue) : BigInt(product.unitCost) * stock;
  const next = proposal.unitCost === null ? null :
    proposal.unitCost === product.unitCost && currentCode === nextCode ? current : BigInt(proposal.unitCost) * stock;
  const difference = current !== null && next !== null && currentCode && currentCode === nextCode ? next - current : null;
  const display = (amount: number | bigint | null | undefined, code?: string | null) =>
    amount == null ? t("Belum dinilai", "Unknown") : !code ? t("Mata uang tidak diketahui", "Unknown currency")
      : formatMoney(String(amount), code, code === currency.code ? currency.minorUnit : undefined);
  return <div className="space-y-3 text-sm">
    <dl className="space-y-2 tabular-nums [&>div]:flex [&>div]:flex-wrap [&>div]:justify-between [&>div]:gap-x-3 [&_dd]:font-medium">
      <div><dt>{t("Stok saat ini", "Current stock")}</dt><dd>{product.currentStock} {product.unit}</dd></div>
      <div><dt>{t("Harga terbaru", "Current unit cost")}</dt><dd>{display(product.unitCost, currentCode)}</dd></div>
      <div><dt>{t("Harga saya", "My unit cost")}</dt><dd>{proposal.unitCost === null
        ? t("Kosongkan harga", "Clear cost") : display(proposal.unitCost, nextCode)}</dd></div>
      <div className="border-t pt-2"><dt>{t("Nilai stok saat ini", "Current stock value")}</dt><dd>{display(current, currentCode)}</dd></div>
      <div><dt>{t("Nilai setelah perubahan", "Revised stock value")}</dt><dd>{display(next, nextCode)}</dd></div>
      <div className="font-semibold"><dt>{t("Selisih nilai stok", "Change in value")}</dt>
        <dd>{difference === null ? "—" : display(difference, currentCode)}</dd></div>
    </dl>
    {proposal.unitCost === null ? <p className="text-amber-900 dark:text-amber-200">
      {t("Jika harga dikosongkan, nilai stok ini tidak bisa dihitung di Neraca sampai harga diisi kembali.",
        "Clearing the cost excludes this stock from the balance sheet valuation until a cost is entered.")}
    </p> : !nextCode ? <p role="alert">
      {t("Mata uang usulan tidak diketahui. Pertahankan harga terbaru, lalu isi ulang harga perolehan.",
        "The proposed currency is unknown. Keep the current cost and enter a new cost.")}
    </p> : currentCode && currentCode !== nextCode ? <p>
      {t("Mata uang berbeda. BillKu tidak mengonversi harga atau menghitung selisih antar mata uang.",
        "The currencies differ. BillKu does not convert costs or calculate changes across currencies.")}
    </p> : null}
  </div>;
}

export function CostReview({ product }: { product: Product }) {
  const t = useCopy();
  const products = useTranslations("products");
  const { isOnline } = useSync();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const conflictId = product.costConflict?.id;
  const ready = isOnline && product.syncStatus === "synced";
  const title = t("Tinjau harga perolehan", "Review unit cost");

  useEffect(() => {
    if (!open || !product.id || !conflictId) return;
    const controller = new AbortController();
    async function load(id: string) {
      const db = getBusinessDb();
      const [currency] = await Promise.all([getBusinessCurrency(db.businessId, controller.signal), refreshProducts(true)]);
      const current = await db.products.get(id);
      if (!current?.costConflict || current.costConflict.id !== conflictId || !current.costVersion ||
          current.syncStatus !== "synced" || !Number.isSafeInteger(current.currentStock)) throw Error();
      if (!controller.signal.aborted) setSnapshot({ product: current, version: current.costVersion, proposal: current.costConflict, currency });
    }
    void load(product.id).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, product.id, conflictId]);

  const stale = failed || (!!snapshot && snapshot.version !== product.costVersion);
  const canApply = snapshot && (snapshot.proposal.unitCost === null || !!snapshot.proposal.unitCostCurrencyCode);
  async function resolve(apply: boolean) {
    if (saving || !ready || !navigator.onLine || stale || !snapshot || !product.id || (apply && (!checked || !canApply))) return;
    setSaving(true);
    try {
      await productService.resolveCost(product.id, snapshot.proposal.id, snapshot.version, apply);
      setOpen(false);
      toast.info(apply ? products("saveQueued") : t("Harga terbaru dipertahankan.", "Current unit cost retained."));
    } catch { setFailed(true); }
    finally { setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={value => {
    if (saving) return;
    setChecked(false);
    setFailed(false);
    setSnapshot(null);
    setOpen(value);
  }}>
    <div className="space-y-1 whitespace-normal">
      <DialogTrigger asChild>
        <Button variant="outline" disabled={!ready} className="h-auto min-h-11 max-w-full whitespace-normal">{title}</Button>
      </DialogTrigger>
      {!ready && <p className="text-xs text-muted-foreground">{isOnline ? products("pending") :
        t("Hubungkan ke internet untuk meninjau.", "Reconnect to review.")}</p>}
    </div>
    <DialogContent className="flex max-h-[92dvh] flex-col overflow-y-auto p-4 sm:max-w-md sm:p-6" showCloseButton={!saving}>
      <DialogHeader className="pr-7 text-left">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {snapshot?.product.name ?? product.name} · {t("Data produk berubah sejak Anda menyunting harga. Harga Anda belum diterapkan.",
            "This product changed after you edited the cost. Your cost has not been applied.")}
        </DialogDescription>
      </DialogHeader>
      {!ready || stale ? <p role="alert" className="text-sm text-destructive">
        {t("Tutup dan tinjau ulang saat tersambung untuk memeriksa data terbaru.",
          "Close and review again when connected to check the latest data.")}
      </p> : !snapshot ? <p role="status" className="text-sm">{products("loadingCosts")}</p> : <>
        <div className="min-w-0 wrap-anywhere"><CostImpact {...snapshot} /></div>
        {canApply && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={checked} disabled={saving}
            onChange={event => setChecked(event.target.checked)} />
          {t("Saya sudah memeriksa dampak perubahan harga ini.", "I reviewed the effect of changing this cost.")}
        </label>}
        <DialogFooter className="grid gap-2 sm:grid">
          <Button disabled={saving} onClick={() => resolve(false)}>{t("Pertahankan harga terbaru", "Keep current cost")}</Button>
          {canApply && <Button variant="outline" disabled={saving || !checked} onClick={() => resolve(true)}>
            {t("Terapkan harga saya", "Apply my cost")}</Button>}
        </DialogFooter>
      </>}
    </DialogContent>
  </Dialog>;
}
