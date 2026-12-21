import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { useSync } from "@/components/sync-provider";
import { getBusinessCurrency, useBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { getBusinessDb, type Product } from "@/lib/db";
import { productService } from "@/lib/db/products";
import { refreshProducts } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";
import { useCostHolds } from "./use-cost-holds";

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

function useValuation(product: Product, proposal: Snapshot["proposal"], currency: InvoiceCurrency | null) {
  const t = useCopy();
  const currentCode = product.unitCostCurrencyCode;
  const nextCode = proposal.unitCostCurrencyCode;
  const stock = Number.isSafeInteger(product.currentStock) ? BigInt(product.currentStock!) : null;
  // The carrying value can differ from quantity × rounded weighted cost.
  const current = product.unitCost == null || stock === null ? null : product.stockValue != null
    ? BigInt(product.stockValue) : BigInt(product.unitCost) * stock;
  const next = proposal.unitCost === null || stock === null ? null :
    proposal.unitCost === product.unitCost && currentCode === nextCode ? current : BigInt(proposal.unitCost) * stock;
  const difference = current !== null && next !== null && currentCode && currentCode === nextCode ? next - current : null;
  const display = (amount: number | bigint | null | undefined, code?: string | null) =>
    amount == null ? t("Belum dinilai", "Unknown") : !code ? t("Mata uang tidak diketahui", "Unknown currency")
      : formatMoney(String(amount), code, code === currency?.code ? currency.minorUnit : undefined);
  return { currentCode, nextCode, current: display(current, currentCode), next: display(next, nextCode),
    difference: difference === null ? "—" : display(difference, currentCode), display };
}

export function CostAlerts() {
  const holds = useCostHolds();
  const t = useCopy();
  if (holds === null) return <p role="status" className="text-sm text-destructive print:hidden">
    {t("Tinjauan HPP di perangkat ini belum bisa dimuat.", "Could not load cost reviews on this device.")}
  </p>;
  if (!holds?.conflicts.length) return null;
  return <section aria-labelledby="cost-alerts" className="border-y border-amber-500/50 bg-amber-50/60 px-4 py-4 text-sm dark:bg-amber-950/20 sm:px-6 print:hidden">
    <h2 id="cost-alerts" className="text-base font-semibold">{t("HPP perlu ditinjau", "Review inventory costs")}</h2>
    <p className="mt-1 text-muted-foreground">{t("Periksa usulan di perangkat ini sebelum menutup buku.",
      "Review the proposed costs on this device before closing the books.")}</p>
    <ConflictList conflicts={holds.conflicts} />
  </section>;
}

function ConflictList({ conflicts }: { conflicts: Product[] }) {
  const currency = useBusinessCurrency();
  return <ul className="mt-3 max-h-72 divide-y overflow-y-auto border-t" aria-live="polite">
    {conflicts.map(product => <ConflictRow key={product.costConflict!.id} product={product} currency={currency} />)}
  </ul>;
}

function ConflictRow({ product, currency }: { product: Product; currency: InvoiceCurrency | null }) {
  const t = useCopy();
  const proposal = product.costConflict!;
  const { current, next, difference } = useValuation(product, proposal, currency);
  return <li><Link href={"/dashboard/products?filter=missing-cost&conflict=" + encodeURIComponent(proposal.id)}
    prefetch={false} className="flex items-center justify-between gap-3 rounded-sm py-3 outline-offset-[-2px] hover:bg-secondary/60">
    <div className="min-w-0 space-y-1 wrap-anywhere">
      <p className="font-semibold">{product.name}{product.archivedAt && " · " + t("Diarsipkan", "Archived")}</p>
      <p className="tabular-nums">{t("Nilai stok", "Stock value")} {current} → {next}</p>
      <p className="text-xs font-medium tabular-nums">{t("Selisih", "Change")} {difference}</p>
    </div>
    <ArrowUpRight aria-hidden className="size-4 shrink-0 text-primary" />
  </Link></li>;
}

function CostImpact({ product, proposal, currency }: Snapshot) {
  const t = useCopy();
  const { currentCode, nextCode, current, next, difference, display } = useValuation(product, proposal, currency);
  return <div className="space-y-3 text-sm">
    <dl className="space-y-2 tabular-nums [&>div]:flex [&>div]:flex-wrap [&>div]:justify-between [&>div]:gap-x-3 [&_dd]:font-medium">
      <div><dt>{t("Stok saat ini", "Current stock")}</dt><dd>{product.currentStock} {product.unit}</dd></div>
      <div><dt>{t("Harga terbaru", "Current unit cost")}</dt><dd>{display(product.unitCost, currentCode)}</dd></div>
      <div><dt>{t("Harga saya", "My unit cost")}</dt><dd>{proposal.unitCost === null
        ? t("Kosongkan harga", "Clear cost") : display(proposal.unitCost, nextCode)}</dd></div>
      <div className="border-t pt-2"><dt>{t("Nilai stok saat ini", "Current stock value")}</dt><dd>{current}</dd></div>
      <div><dt>{t("Nilai setelah perubahan", "Revised stock value")}</dt><dd>{next}</dd></div>
      <div className="font-semibold"><dt>{t("Selisih nilai stok", "Change in value")}</dt>
        <dd>{difference}</dd></div>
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
