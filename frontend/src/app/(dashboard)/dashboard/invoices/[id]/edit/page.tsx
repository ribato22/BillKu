"use client";

import { useEffect, useState, use } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ArrowLeft, Plus, Trash2, Save, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatMoney, lineTotal, toMinorUnits } from "@/lib/money";
import { useBusinessCurrency, type InvoiceCurrency } from "@/components/use-business-currency";
import { InvoiceCatalogPicker, type CatalogCustomer, type CatalogProduct } from "@/components/invoice-catalog-picker";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { InvoiceTaxField } from "@/components/invoice-tax-field";
import { percentFromBps, percentToBps, taxInMinorUnits } from "@/lib/invoice-tax";

interface LineItem {
  tempId: string;
  productId: string;
  description: string;
  qty: string;
  priceInput: string;
  unitPrice: number;
  total: number;
}

export default function EditInvoicePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const t = useTranslations("invoiceEdit");
  const common = useTranslations("common");
  const tax = useTranslations("settings.tax");
  const detailHref = `/dashboard/invoices/${encodeURIComponent(id)}`;
  const router = useRouter();
  const catalog = useBusinessCurrency();
  const [currency, setCurrency] = useState<InvoiceCurrency | null>(null);
  const [discount, setDiscount] = useState<{ type?: string; value: number }>({ value: 0 });
  const tDetail = useTranslations("invoiceDetail");
  const separatePrices = !!currency && !!catalog && (currency.code !== catalog.code || currency.minorUnit !== catalog.minorUnit);
  const formatPrice = (amount: number) => currency && Number.isSafeInteger(amount) ? formatMoney(amount, currency.code, currency.minorUnit) : "—";
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [invoiceNumber, setInvoiceNumber] = useState("");

  const [customer, setCustomer] = useState<CatalogCustomer | null>(null);
  const [issueDate, setIssueDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [invoiceRateBps, setInvoiceRateBps] = useState(0);
  const [overrideRate, setOverrideRate] = useState<string | null>(null);
  const rateBps = overrideRate === null ? invoiceRateBps : percentToBps(overrideRate);
  const [items, setItems] = useState<LineItem[]>([]);
  const [originalItems, setOriginalItems] = useState<LineItem[]>([]);
  const replacingItems = items.length !== originalItems.length || items.some((item, index) => {
    const original = originalItems[index];
    return item.productId !== original.productId || item.description !== original.description ||
      Number(item.qty) !== Number(original.qty) || item.unitPrice !== original.unitPrice;
  });
  // A metadata edit keeps the stored amounts. Replacing the list reprices every line on the server.
  const amountFor = (item: LineItem) => replacingItems ? lineTotal(Number(item.qty), item.unitPrice) : item.total;

  useEffect(() => {
    const controller = new AbortController();
    async function loadData() {
      try {
        const invoiceRes = await authService.fetchWithAuth(`/invoices/${id}`, { signal: controller.signal });

        if (controller.signal.aborted) return;
        if (!invoiceRes.ok) {
          toast.error(t("invoiceNotFound"));
          router.push("/dashboard/invoices");
          return;
        }

        const invoiceRaw = await invoiceRes.json();
        if (controller.signal.aborted) return;

        // Unwrap {data} wrapper from API response
        const invoiceData = invoiceRaw.data || invoiceRaw;

        setCurrency({ code: invoiceData.currencyCode, minorUnit: invoiceData.currencyMinorUnit });
        setDiscount({ type: invoiceData.discountType, value: invoiceData.discountValue ?? 0 });

        // Populate form from server invoice
        setInvoiceNumber(invoiceData.invoiceNumber || "");
        setCustomer(invoiceData.customer);

        // Safe date parsing with fallback
        const parseDate = (d: string | undefined | null): string => {
          if (!d) return new Date().toISOString().split("T")[0];
          const parsed = new Date(d);
          if (isNaN(parsed.getTime())) return new Date().toISOString().split("T")[0];
          return parsed.toISOString().split("T")[0];
        };
        setIssueDate(parseDate(invoiceData.issueDate));
        setDueDate(parseDate(invoiceData.dueDate));
        setNotes(invoiceData.notes || "");

        setInvoiceRateBps(invoiceData.taxEnabled ? invoiceData.taxRateBps : 0);
        setOverrideRate(null);

        // Convert items
        const serverItems = invoiceData.items || [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const loadedItems = serverItems.map((item: any) => ({
          tempId: generateId(),
          productId: item.productId || "",
          description: item.description || item.product?.name || "",
          qty: String(item.qty),
          unitPrice: item.unitPrice,
          priceInput: String(item.unitPrice / 10 ** invoiceData.currencyMinorUnit),
          total: item.total,
        }));
        setItems(loadedItems);
        setOriginalItems(loadedItems);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error("Failed to load invoice:", error);
        toast.error(t("failedLoadInvoice"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void loadData();
    return () => controller.abort();
  }, [id, router, t]);

  function addItem() {
    setItems([
      ...items,
      {
        tempId: generateId(),
        productId: "",
        description: "",
        qty: "1",
        unitPrice: 0,
        priceInput: "",
        total: 0,
      },
    ]);
  }

  function selectProduct(tempId: string, product: CatalogProduct) {
    if (!currency || !catalog) return;
    const unitPrice = separatePrices ? 0 : product.price;
    const priceInput = separatePrices ? "" : String(unitPrice / 10 ** currency.minorUnit);
    setItems(current => current.map(item => item.tempId === tempId ? {
      ...item, productId: product.id, description: product.name, unitPrice, priceInput,
    } : item));
  }

  function updateItem(tempId: string, field: "qty" | "priceInput", value: string) {
    setItems(current =>
      current.map((item) => {
        if (item.tempId !== tempId) return item;

        const updated = { ...item, [field]: value };

        if (field === "priceInput" && currency) {
          const minor = toMinorUnits(String(value), currency.minorUnit);
          updated.unitPrice = Number.isFinite(minor) ? minor : 0;
        }
        return updated;
      })
    );
  }

  function removeItem(tempId: string) {
    setItems(items.filter((item) => item.tempId !== tempId));
  }

  function calculateSubtotal(): number {
    return items.reduce((sum, item) => sum + amountFor(item), 0);
  }

  function calculateDiscount(): number {
    if (discount.type === "percent") return taxInMinorUnits(calculateSubtotal(), discount.value * 100);
    return discount.type === "amount" ? discount.value : 0;
  }

  function calculateTax(): number {
    return rateBps === null ? NaN : taxInMinorUnits(calculateSubtotal() - calculateDiscount(), rateBps);
  }

  function calculateTotal(): number {
    return calculateSubtotal() - calculateDiscount() + calculateTax();
  }

  async function handleSubmit() {
    if (saving || !currency || !catalog || rateBps === null || !Number.isSafeInteger(calculateTotal())) return;
    if (separatePrices && items.some(item => !Number.isFinite(toMinorUnits(item.priceInput, currency.minorUnit)))) {
      toast.error(t("completeAllItems"));
      return;
    }
    if (!customer) {
      toast.error(t("selectCustomer"));
      return;
    }
    if (items.length === 0) {
      toast.error(t("addMinOneItem"));
      return;
    }
    if (items.some(item => Number(item.qty) < 0.01)) {
      toast.error(common("invalidQuantity"));
      return;
    }
    if (items.some((item) => !item.productId && !item.description)) {
      toast.error(t("completeAllItems"));
      return;
    }

    try {
      setSaving(true);

      const payload = {
        customerId: customer.id,
        issueDate,
        dueDate,
        notes,
        ...(overrideRate !== null && { taxEnabled: rateBps > 0, taxRateBps: rateBps }),
        ...(replacingItems && { items: items.map((item) => ({
          productId: item.productId || undefined,
          description: item.description,
          qty: Number(item.qty),
          unitPrice: item.unitPrice,
        })) }),
      };

      const res = await authService.fetchWithAuth(`/invoices/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast.error(data.message || t("failedUpdate"));
        setSaving(false);
        return;
      }
      toast.success(t("invoiceUpdated"));
      router.replace(detailHref);
    } catch (error) {
      console.error("Failed to update invoice:", error);
      toast.error(t("failedUpdate"));
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button asChild variant="ghost" size="icon" className="size-11">
          <Link href={detailHref} aria-label={common("back")}>
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            {t("editTitle", { invoiceNumber })}
          </h1>
          <p className="text-muted-foreground">
            {t("subtitle")}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Main Form */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer & Dates */}
          <Card>
            <CardHeader>
              <CardTitle>{t("invoiceInfo")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="customer">{t("customerLabel")}</Label>
                <InvoiceCatalogPicker id="customer" kind="customer" selectedId={customer?.id}
                  label={customer?.name} onChoose={setCustomer} />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="issueDate">{t("issueDate")}</Label>
                  <Input
                    id="issueDate"
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="dueDate">{t("dueDate")}</Label>
                  <Input
                    id="dueDate"
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                  />
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Line Items */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle>{t("lineItems")}</CardTitle>
              <Button size="sm" onClick={addItem} disabled={!currency || !catalog}>
                <Plus className="mr-2 h-4 w-4" /> {t("addItem")}
              </Button>
            </CardHeader>
            <CardContent>
              {items.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  {t("noItems")}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[40%]">{t("productColumn")}</TableHead>
                      <TableHead className="text-center">{t("qtyColumn")}</TableHead>
                      <TableHead className="text-right">{t("priceColumn")} ({currency?.code})</TableHead>
                      <TableHead className="text-right">{t("totalColumn")}</TableHead>
                      <TableHead className="w-[50px]"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.map((item) => (
                      <TableRow key={item.tempId}>
                        <TableCell>
                          <InvoiceCatalogPicker kind="product" currency={catalog}
                            disabled={!catalog || !currency} selectedId={item.productId} label={item.description}
                            usedIds={items.filter(other => other.tempId !== item.tempId).map(other => other.productId)}
                            onChoose={product => selectProduct(item.tempId, product)} />
                        </TableCell>
                        <TableCell>
                          <Input
                            type="number"
                            min={0.01}
                            step="any"
                            inputMode="decimal"
                            aria-label={t("qtyColumn")}
                            value={item.qty}
                            onChange={(e) =>
                              updateItem(
                                item.tempId,
                                "qty",
                                e.target.value
                              )
                            }
                            className="w-20 text-center"
                          />
                        </TableCell>
                        <TableCell className="text-right">
                          {separatePrices && currency ? (
                            <Input
                              aria-label={`${t("priceColumn")} (${currency.code})`}
                              type="number"
                              min="0"
                              step={10 ** -currency.minorUnit}
                              value={item.priceInput}
                              onChange={e => updateItem(item.tempId, "priceInput", e.target.value)}
                              className="min-w-24 text-right"
                            />
                          ) : formatPrice(item.unitPrice)}
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          {formatPrice(amountFor(item))}
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-destructive"
                            onClick={() => removeItem(item.tempId)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          {/* Notes */}
          <Card>
            <CardHeader>
              <CardTitle>{t("notesTitle")}</CardTitle>
            </CardHeader>
            <CardContent>
              <Textarea
                placeholder={t("notesPlaceholder")}
                maxLength={4000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
              />
            </CardContent>
          </Card>
        </div>

        {/* Summary Sidebar */}
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>{t("summary")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("subtotal")}</span>
                <span>{formatPrice(calculateSubtotal())}</span>
              </div>

              {calculateDiscount() > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{tDetail("discount")}</span>
                  <span>−{formatPrice(calculateDiscount())}</span>
                </div>
              )}
              <InvoiceTaxField value={overrideRate ?? percentFromBps(invoiceRateBps)} onChange={setOverrideRate}
                invalid={rateBps === null} amount={formatPrice(calculateTax())} />
              {rateBps !== null && !Number.isSafeInteger(calculateTotal()) &&
                <p role="alert" className="text-sm text-destructive">{tax("amountTooLarge")}</p>}

              <div className="border-t pt-4 flex justify-between font-bold text-lg">
                <span>Total</span>
                <span className="text-primary">
                  {formatPrice(calculateTotal())}
                </span>
              </div>

              <Button
                className="min-h-11 w-full"
                size="lg"
                onClick={handleSubmit}
                disabled={saving || !currency || !catalog || rateBps === null || !Number.isSafeInteger(calculateTotal())}
                aria-busy={saving}
              >
                <Save className="mr-2 h-4 w-4" />
                {saving ? t("saving") : t("updateInvoice")}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
