"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { liveQuery } from "dexie";
import { useSearchParams } from "next/navigation";
import { MissingProductCosts } from "./missing-product-costs";
import { useAuth } from "@/components/auth-provider";
import { useBusinessCurrency } from "@/components/use-business-currency";
import { CatalogCsvImport } from "@/components/catalog-csv-import";
import { formatMoney, toMinorUnits } from "@/lib/money";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Plus,
  Search,
  Pencil,
  Trash2,
  Package,
  Loader2,
  Cloud,
  CloudOff,
} from "lucide-react";
import { toast } from "sonner";
import { productService } from "@/lib/db/products";
import { getBusinessDb, type Product } from "@/lib/db";
import { refreshProducts } from "@/lib/db/remote-cache";

export default function ProductsPage() {
  return <Suspense><ProductsView /></Suspense>;
}

function ProductsView() {
  const params = useSearchParams();
  const { role } = useAuth();
  return role === "owner" && params.get("filter") === "missing-cost" ? <MissingProductCosts /> : <ProductCatalog />;
}

function ProductCatalog() {
  const t = useTranslations("products");
  const tc = useTranslations("common");
  const { role } = useAuth();
  const [currencyRevision, setCurrencyRevision] = useState(0);
  const currency = useBusinessCurrency(currencyRevision);
  const [products, setProducts] = useState<Product[]>([]);
  const canEdit = role === "owner" || role === "admin";
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [costEdited, setCostEdited] = useState(false);
  const [formData, setFormData] = useState({
    name: "",
    description: "",
    price: "",
    unitCost: "",
    unit: "pcs",
    sku: "",
    isActive: true,
    trackStock: false,
    currentStock: 0,
    lowStockAlert: "",
  });

  // Sync may restore a rejected deletion in another tab or after reconnect.
  useEffect(() => {
    const subscription = liveQuery(() => searchQuery.trim()
      ? productService.search(searchQuery)
      : getBusinessDb().products.orderBy("name").toArray()
    ).subscribe(setProducts);
    return () => subscription.unsubscribe();
  }, [searchQuery]);

  const loadProducts = useCallback(async () => {
    try {
      await refreshProducts();
    } catch (error) {
      console.error("Failed to load products:", error);
      toast.error(t("loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadProducts();
  }, [loadProducts]);

  function openCreateDialog() {
    setEditingProduct(null);
    setCostEdited(false);
    setFormData({
      name: "",
      description: "",
      price: "",
      unitCost: "",
      unit: "pcs",
      sku: "",
      isActive: true,
      trackStock: false,
      currentStock: 0,
      lowStockAlert: "",
    });
    setIsDialogOpen(true);
  }

  function openEditDialog(product: Product) {
    setEditingProduct(product);
    setCostEdited(false);
    setFormData({
      name: product.name,
      description: product.description || "",
      price: currency ? String(product.price / 10 ** currency.minorUnit) : "",
      unitCost: role === "owner" && currency && product.unitCost != null && product.unitCostCurrencyCode === currency.code
        ? String(product.unitCost / 10 ** currency.minorUnit) : "",
      unit: product.unit,
      sku: product.sku || "",
      isActive: product.isActive,
      trackStock: product.trackStock ?? false,
      currentStock: product.currentStock ?? 0,
      lowStockAlert: product.lowStockAlert?.toString() ?? "",
    });
    setIsDialogOpen(true);
  }

  async function handleSubmit() {
    if (!formData.name.trim()) {
      toast.error(t("nameRequired"));
      return;
    }
    if (!currency) return;
    const price = toMinorUnits(formData.price, currency.minorUnit);
    if (!Number.isSafeInteger(price)) {
      toast.error(t("priceRequired"));
      return;
    }
    const { unitCost: costInput, currentStock, ...fields } = formData;
    const unitCost = costInput === "" ? null : toMinorUnits(costInput.replace(",", "."), currency.minorUnit);
    if (costEdited && unitCost !== null && !Number.isSafeInteger(unitCost)) {
      toast.error(t("invalidUnitCost", { currency: currency.code }));
      return;
    }

    try {
      const productData = {
        ...fields,
        price,
        ...(role === "owner" && costEdited ? { unitCost, unitCostCurrencyCode: currency.code } : {}),
        lowStockAlert: formData.lowStockAlert ? Number(formData.lowStockAlert) : null,
      };

      if (editingProduct) {
        await productService.update(editingProduct.id!, productData);
        toast.success(t("updateSuccess"));
      } else {
        await productService.create({ ...productData, currentStock });
        toast.success(t("addSuccess"));
      }
      setIsDialogOpen(false);
      loadProducts();
    } catch (error) {
      console.error("Failed to save product:", error);
      toast.error(t("saveError"));
    }
  }

  async function handleDelete(product: Product) {
    if (!confirm(t("deleteConfirm", { name: product.name }))) return;

    try {
      await productService.hardDelete(product.id!);
      toast.info(t("deleteQueued"));
    } catch (error) {
      console.error("Failed to delete product:", error);
      toast.error(t("deleteError"));
    }
  }

  function getSyncBadge(status: Product["syncStatus"]) {
    switch (status) {
      case "synced":
        return (
          <Badge variant="outline" className="text-green-600">
            <Cloud className="mr-1 h-3 w-3" /> Synced
          </Badge>
        );
      case "pending":
        return (
          <Badge variant="outline" className="text-yellow-600">
            <CloudOff className="mr-1 h-3 w-3" /> Pending
          </Badge>
        );
      default:
        return <Badge variant="destructive">Conflict</Badge>;
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          <p className="text-muted-foreground">
            {t("subtitle")}
          </p>
        </div>
        {canEdit && <div className="flex flex-wrap gap-2">
          <CatalogCsvImport kind="products" owner={role === "owner"} currency={currency} onImported={async () => {
            setCurrencyRevision(value => value + 1);
            const rows = await productService.getAll(true);
            setProducts(rows);
            setSearchQuery("");
          }} />
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={openCreateDialog}>
              <Plus className="mr-2 h-4 w-4" /> {t("addProduct")}
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {editingProduct ? t("editProduct") : t("addNew")}
              </DialogTitle>
              <DialogDescription>
                {editingProduct
                  ? t("editInfo")
                  : t("fillNew")}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="name">{t("nameLabel")}</Label>
                <Input
                  id="name"
                  placeholder={t("namePlaceholder")}
                  value={formData.name}
                  onChange={(e) =>
                    setFormData({ ...formData, name: e.target.value })
                  }
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="description">{t("descriptionLabel")}</Label>
                <Input
                  id="description"
                  placeholder={t("descriptionPlaceholder")}
                  value={formData.description}
                  onChange={(e) =>
                    setFormData({ ...formData, description: e.target.value })
                  }
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="price">{t("sellingPrice")} ({currency?.code ?? "…"}) *</Label>
                  <Input
                    id="price"
                    type="number"
                    min={0}
                    disabled={!currency}
                    step={currency ? 10 ** -currency.minorUnit : 1}
                    placeholder="0"
                    value={formData.price}
                    onChange={e => setFormData({ ...formData, price: e.target.value })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="unit">{t("unitLabel")}</Label>
                  <Input
                    id="unit"
                    placeholder={t("unitPlaceholder")}
                    value={formData.unit}
                    onChange={(e) =>
                      setFormData({ ...formData, unit: e.target.value })
                    }
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="sku">{t("skuLabel")}</Label>
                <Input
                  id="sku"
                  placeholder={t("skuPlaceholder")}
                  value={formData.sku}
                  onChange={(e) =>
                    setFormData({ ...formData, sku: e.target.value })
                  }
                />
              </div>
              <div className="flex items-center gap-3 pt-2">
                <input
                  type="checkbox"
                  id="trackStock"
                  checked={formData.trackStock}
                  onChange={(e) =>
                    setFormData({ ...formData, trackStock: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-gray-300"
                />
                <Label htmlFor="trackStock">{t("trackStock")}</Label>
              </div>
              {role === "owner" && (formData.trackStock || editingProduct?.unitCost != null) &&
                  <div className="space-y-2">
                    <Label htmlFor="unitCost">{t("unitCost")} ({currency?.code ?? "…"})</Label>
                    <Input id="unitCost" type="text" inputMode="decimal" disabled={!currency}
                      aria-describedby="unitCostHint" value={formData.unitCost}
                      onChange={e => {
                        setCostEdited(true);
                        setFormData({ ...formData, unitCost: e.target.value });
                      }} />
                    <p id="unitCostHint" className="text-xs text-muted-foreground">
                      {currency && editingProduct?.unitCost != null && editingProduct.unitCostCurrencyCode && editingProduct.unitCostCurrencyCode !== currency.code
                        ? t("oldUnitCost", { amount: formatMoney(editingProduct.unitCost, editingProduct.unitCostCurrencyCode), currency: currency.code })
                        : t("unitCostHint")}
                    </p>
                  </div>}
              {formData.trackStock && (
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="currentStock">{t(editingProduct ? "currentStock" : "initialStock")}</Label>
                    <Input
                      id="currentStock"
                      type="number"
                      readOnly={!!editingProduct}
                      aria-describedby={editingProduct ? "stockCountHint" : undefined}
                      placeholder="0"
                      value={formData.currentStock}
                      onChange={editingProduct ? undefined : (e) =>
                        setFormData({
                          ...formData,
                          currentStock: Number(e.target.value),
                        })
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="lowStockAlert">{t("lowStockAlert")}</Label>
                    <Input
                      id="lowStockAlert"
                      type="number"
                      placeholder={t("lowStockPlaceholder")}
                      value={formData.lowStockAlert}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          lowStockAlert: e.target.value,
                        })
                      }
                    />
                  </div>
                  {editingProduct && <p id="stockCountHint" className="col-span-2 text-sm text-muted-foreground">
                    {role === "owner" ? <>{t("stockCountHint")}{" "}
                      <Link className="font-medium text-primary underline underline-offset-4" href="/dashboard/stock">
                        {t("goToStock")}
                      </Link>
                    </> : t("ownerStockCount")}
                  </p>}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsDialogOpen(false)}>
                {tc("cancel")}
              </Button>
              <Button disabled={!currency} onClick={handleSubmit}>
                {editingProduct ? tc("save") : tc("add")}
              </Button>
            </DialogFooter>
          </DialogContent>
          </Dialog>
        </div>}
      </div>

      <Card className="gap-3">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="flex items-baseline gap-2 text-sm font-medium text-muted-foreground">
            {t("totalProducts")}
            <span className="bk-amount text-xl font-semibold text-foreground">{products.length}</span>
          </CardTitle>
          <div className="relative w-full sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={t("searchPlaceholder")}
              placeholder={t("searchPlaceholder")}
              className="pl-10"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (!e.target.value.trim()) void loadProducts();
              }}
            />
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : products.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Package className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">{t("noProducts")}</h3>
              {canEdit && <><p className="text-muted-foreground">
                {t("addFirst")}
              </p>
              <Button className="mt-4" onClick={openCreateDialog}>
                <Plus className="mr-2 h-4 w-4" /> {t("addProduct")}
              </Button></>}
            </div>
          ) : (
            <Table role="table" className="max-lg:block">
              <TableHeader role="rowgroup" className="max-lg:sr-only">
                <TableRow role="row">
                  <TableHead role="columnheader" scope="col">{tc("name")}</TableHead>
                  <TableHead role="columnheader" scope="col">{t("sku")}</TableHead>
                  <TableHead role="columnheader" scope="col" className="text-right">{t("sellingPrice")}</TableHead>
                  <TableHead role="columnheader" scope="col">{tc("unit")}</TableHead>
                  <TableHead role="columnheader" scope="col">{t("syncStatus")}</TableHead>
                  {canEdit && <TableHead role="columnheader" scope="col" className="w-[100px]">{tc("actions")}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody role="rowgroup" className="max-lg:block">
                {products.map((product) => (
                  <TableRow role="row" key={product.id} className="max-lg:grid max-lg:grid-cols-2 max-lg:items-baseline max-lg:gap-x-2 max-lg:gap-y-1 max-lg:p-4 max-lg:[&>td]:p-0 max-lg:[&>td]:whitespace-normal max-lg:[&>td]:wrap-anywhere">
                    <TableCell role="cell" className="max-lg:row-start-1">
                      <div>
                        <div className="font-medium">{product.name}</div>
                        {product.description && (
                          <div className="max-w-[200px] truncate text-sm text-muted-foreground max-lg:max-w-full">
                            {product.description}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell role="cell" className="bk-code max-lg:row-start-2 max-lg:text-xs max-lg:text-muted-foreground">{product.sku || "-"}</TableCell>
                    <TableCell role="cell" className="bk-amount text-right font-semibold max-lg:col-start-2 max-lg:row-start-1">
                      {currency ? formatMoney(product.price, currency.code, currency.minorUnit) : "—"}
                      {role === "owner" && (product.trackStock || product.unitCost != null) && <p className="text-xs font-normal text-muted-foreground">
                        {t("costValue", { value: product.unitCost == null || !product.unitCostCurrencyCode ? t("missingUnitCost") :
                          formatMoney(product.unitCost, product.unitCostCurrencyCode, product.unitCostCurrencyCode === currency?.code ? currency.minorUnit : undefined) })}
                      </p>}
                    </TableCell>
                    <TableCell role="cell" className="max-lg:col-start-2 max-lg:row-start-2 max-lg:text-right max-lg:text-xs max-lg:text-muted-foreground">{product.unit}</TableCell>
                    <TableCell role="cell" className="max-lg:row-start-3 max-lg:self-center">{getSyncBadge(product.syncStatus)}</TableCell>
                    {canEdit && <TableCell role="cell" className="max-lg:col-start-2 max-lg:row-start-3">
                      <div className="flex items-center gap-2 max-lg:justify-end max-lg:[&>button]:size-11">
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={tc("edit")}
                          disabled={!currency}
                          onClick={() => openEditDialog(product)}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        {role === "owner" && <Button
                          aria-label={tc("delete")}
                          variant="ghost"
                          size="icon"
                          className="text-destructive"
                          onClick={() => handleDelete(product)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>}
                      </div>
                    </TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
