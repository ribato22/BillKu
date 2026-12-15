"use client";

import { useEffect, useRef, useState, use } from "react";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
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
import { InvoiceCatalogPicker, type CatalogProduct } from "@/components/invoice-catalog-picker";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { InvoiceDiscountField } from "@/components/invoice-discount-field";
import { InvoiceTaxField } from "@/components/invoice-tax-field";
import { discountFromStored, discountInputSchema, emptyDiscount, invoiceDiscount } from "@/lib/invoice-discount";
import { percentFromBps, percentToBps, taxInMinorUnits } from "@/lib/invoice-tax";

const fieldsSchema = z.object({
  customer: z.object({ id: z.string(), name: z.string() }).nullable(),
  issueDate: z.string(), dueDate: z.string(), notes: z.string(), overrideRate: z.string().nullable(),
  discount: discountInputSchema.optional(),
  items: z.array(z.object({
    tempId: z.string(), productId: z.string(), description: z.string(), qty: z.string(),
    priceInput: z.string(), manualPrice: z.boolean().optional(), unitPrice: z.int().nonnegative(), total: z.int().nonnegative(),
  })),
});
type EditFields = z.infer<typeof fieldsSchema>;
type LineItem = EditFields["items"][number];
const recoveredEdit = z.object({ version: z.iso.datetime(), fields: fieldsSchema });
type EditStatus = "clean" | "saved" | "restored" | "storage" | "conflict" | "changed";

export default function EditInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { user, business } = useAuth();
  if (!user || !business) return null;
  const storageKey = `billku:invoice-edit:v1:${user.id}:${business.id}:${id}`;
  return <EditDraft key={storageKey} id={id} storageKey={storageKey} />;
}

function EditDraft({ id, storageKey }: { id: string; storageKey: string }) {
  const lastCopy = useRef<string | null>(null);
  const [version, setVersion] = useState("");
  const [status, setStatus] = useState<EditStatus>("clean");
  const [fields, setFields] = useState<EditFields>({
    customer: null, issueDate: "", dueDate: "", notes: "", overrideRate: null, items: [],
  });
  const { customer, issueDate, dueDate, notes, overrideRate, items } = fields;
  const stale = status === "changed" || status === "conflict";
  const readOnly = stale || !version;

  function edit(patch: Partial<EditFields>) {
    if (readOnly || saving) return;
    const next = { ...fields, ...patch };
    setFields(next);
    try {
      if (localStorage.getItem(storageKey) !== lastCopy.current) {
        setStatus("changed");
        return;
      }
      const raw = JSON.stringify({ version, fields: fieldsSchema.parse(next) });
      localStorage.setItem(storageKey, raw);
      lastCopy.current = raw;
      setStatus("saved");
    } catch {
      setStatus("storage");
    }
  }

  function clearLocal() {
    try {
      if (localStorage.getItem(storageKey) === lastCopy.current) localStorage.removeItem(storageKey);
    } catch { /* The server version check protects a later recovery. */ }
  }

  const t = useTranslations("invoiceEdit");
  const common = useTranslations("common");
  const tax = useTranslations("settings.tax");
  const detailHref = `/dashboard/invoices/${encodeURIComponent(id)}`;
  const router = useRouter();
  const catalog = useBusinessCurrency();
  const [currency, setCurrency] = useState<InvoiceCurrency | null>(null);
  const [originalDiscount, setOriginalDiscount] = useState(emptyDiscount);
  const discountInput = fields.discount ?? originalDiscount;
  const separatePrices = !!currency && !!catalog && (currency.code !== catalog.code || currency.minorUnit !== catalog.minorUnit);
  const formatPrice = (amount: number) => currency && Number.isSafeInteger(amount) ? formatMoney(amount, currency.code, currency.minorUnit) : "—";
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [invoiceNumber, setInvoiceNumber] = useState("");

  const [invoiceRateBps, setInvoiceRateBps] = useState(0);
  const rateBps = overrideRate === null ? invoiceRateBps : percentToBps(overrideRate);
  const [originalItems, setOriginalItems] = useState<LineItem[]>([]);
  const replacingItems = items.length !== originalItems.length || items.some((item, index) => {
    const original = originalItems[index];
    return item.productId !== original.productId || item.description !== original.description ||
      Number(item.qty) !== Number(original.qty) || item.unitPrice !== original.unitPrice;
  });
  // A metadata edit keeps the stored amounts. Replacing the list reprices every line on the server.
  const amountFor = (item: LineItem, index: number) =>
    replacingItems ? lineTotal(Number(item.qty), item.unitPrice) : originalItems[index].total;
  const incompletePrice = currency && items.some(item =>
    (separatePrices || item.manualPrice) && !Number.isSafeInteger(toMinorUnits(item.priceInput, currency.minorUnit)));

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
        setOriginalDiscount(discountFromStored(invoiceData.discountType, invoiceData.discountValue, invoiceData.currencyMinorUnit));

        const version = invoiceData.updatedAt;
        if (!version || !Number.isFinite(Date.parse(version))) throw new Error("Missing draft revision");
        const form: EditFields = {
          customer: invoiceData.customer && { id: invoiceData.customer.id, name: invoiceData.customer.name },
          issueDate: invoiceData.issueDate.slice(0, 10),
          dueDate: invoiceData.dueDate.slice(0, 10),
          notes: invoiceData.notes ?? "",
          overrideRate: null,
          items: invoiceData.items.map((item: { productId?: string; description: string; product?: CatalogProduct;
            qty: number; unitPrice: number; total: number }) => ({
            tempId: generateId(), productId: item.productId || "",
            description: item.description || item.product?.name || "", qty: String(item.qty),
            unitPrice: item.unitPrice, priceInput: String(item.unitPrice / 10 ** invoiceData.currencyMinorUnit),
            total: item.total,
          })),
        };
        setInvoiceNumber(invoiceData.invoiceNumber);
        setInvoiceRateBps(invoiceData.taxEnabled ? invoiceData.taxRateBps : 0);
        setOriginalItems(form.items);
        setVersion(version);
        setFields(form);
        try {
          lastCopy.current = localStorage.getItem(storageKey);
          if (lastCopy.current !== null) {
            const copy = recoveredEdit.parse(JSON.parse(lastCopy.current));
            setFields(copy.fields);
            setStatus(copy.version === version ? "restored" : "conflict");
          }
        } catch { setStatus("storage"); }
        if (invoiceData.status !== "draft") setStatus("conflict");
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
  }, [id, router, t, storageKey]);

  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === storageKey && event.newValue !== lastCopy.current) setStatus("changed");
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey]);

  function addItem() {
    edit({ items: [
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
    ] });
  }

  function selectProduct(tempId: string, product: CatalogProduct) {
    if (!currency || !catalog) return;
    const unitPrice = separatePrices ? 0 : product.price;
    const priceInput = separatePrices ? "" : String(unitPrice / 10 ** currency.minorUnit);
    edit({ items: items.map(item => item.tempId === tempId ? {
      ...item, productId: product.id, description: product.name, unitPrice, priceInput, manualPrice: separatePrices,
    } : item) });
  }

  function updateItem(tempId: string, field: "qty" | "priceInput", value: string) {
    edit({ items: items.map((item) => {
        if (item.tempId !== tempId) return item;

        const updated = { ...item, [field]: value };

        if (field === "priceInput" && currency) {
          const minor = toMinorUnits(String(value), currency.minorUnit);
          updated.manualPrice = true;
          updated.unitPrice = Number.isFinite(minor) ? minor : 0;
        }
        return updated;
      }) });
  }

  function removeItem(tempId: string) {
    edit({ items: items.filter((item) => item.tempId !== tempId) });
  }

  const subtotal = items.reduce((sum, item, index) => sum + amountFor(item, index), 0);
  const discount = invoiceDiscount(discountInput, subtotal, currency?.minorUnit ?? 0);
  const taxable = discount ? subtotal - discount.discountAmount : NaN;
  const taxAmount = rateBps === null ? NaN : taxInMinorUnits(taxable, rateBps);
  const total = taxable + taxAmount;

  async function handleSubmit() {
    if (readOnly || saving || !currency || !catalog || !discount || rateBps === null || !Number.isSafeInteger(total)) return;
    if (incompletePrice) {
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
      if (status !== "storage" && localStorage.getItem(storageKey) !== lastCopy.current) {
        setStatus("changed");
        return;
      }
      setSaving(true);

      const payload = {
        expectedUpdatedAt: version,
        customerId: customer.id,
        issueDate,
        dueDate,
        notes,
        ...(overrideRate !== null && { taxEnabled: rateBps > 0, taxRateBps: rateBps }),
        ...(fields.discount && { discountType: discount.discountType, discountValue: discount.discountValue }),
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
        const data = await res.json().catch(() => null);
        if (res.status === 409 && data?.code === "INVOICE_VERSION_CONFLICT") setStatus("conflict");
        else toast.error(data?.message || t("failedUpdate"));
        setSaving(false);
        return;
      }
      clearLocal();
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

      {status !== "clean" && <div role={stale || status === "storage" ? "alert" : "status"}
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-dashed py-2 text-sm">
        <p className="grow basis-60">{t(status)}</p>
        {stale && <Link href={detailHref} target="_blank" rel="noopener"
          className="inline-flex min-h-11 items-center font-semibold text-primary underline">{t("review")}</Link>}
        <Button variant="outline" type="button" className="min-h-11" disabled={saving} onClick={() => {
          if (!window.confirm(t("discardConfirm"))) return;
          clearLocal();
          window.location.reload();
        }}>{t("discardLocal")}</Button>
      </div>}
      <fieldset disabled={saving || readOnly} className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-3">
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
                  label={customer?.name} onChoose={value => edit({ customer: { id: value.id, name: value.name } })} />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="issueDate">{t("issueDate")}</Label>
                  <Input
                    id="issueDate"
                    type="date"
                    value={issueDate}
                    onChange={(e) => edit({ issueDate: e.target.value })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="dueDate">{t("dueDate")}</Label>
                  <Input
                    id="dueDate"
                    type="date"
                    value={dueDate}
                    onChange={(e) => edit({ dueDate: e.target.value })}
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
                    {items.map((item, index) => (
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
                          {(separatePrices || item.manualPrice) && currency ? (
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
                          {formatPrice(amountFor(item, index))}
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
                onChange={(e) => edit({ notes: e.target.value })}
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
                <span>{formatPrice(subtotal)}</span>
              </div>

              {currency && <InvoiceDiscountField value={discountInput} onChange={discount => edit({ discount })}
                currencyCode={currency.code} invalid={Number.isSafeInteger(subtotal) && !discount}
                amount={formatPrice(discount?.discountAmount ?? NaN)} />}
              <InvoiceTaxField value={overrideRate ?? percentFromBps(invoiceRateBps)} onChange={value => edit({ overrideRate: value })}
                invalid={rateBps === null} amount={formatPrice(taxAmount)} />
              {rateBps !== null && (discount || !Number.isSafeInteger(subtotal)) && !Number.isSafeInteger(total) &&
                <p role="alert" className="text-sm text-destructive">{tax("amountTooLarge")}</p>}

              <div className="border-t pt-4 flex justify-between font-bold text-lg">
                <span>Total</span>
                <span className="text-primary">
                  {formatPrice(total)}
                </span>
              </div>

              <Button
                className="min-h-11 w-full"
                size="lg"
                onClick={handleSubmit}
                disabled={saving || !!incompletePrice || !currency || !catalog || rateBps === null || !Number.isSafeInteger(total)}
                aria-busy={saving}
              >
                <Save className="mr-2 h-4 w-4" />
                {saving ? t("saving") : t("updateInvoice")}
              </Button>
            </CardContent>
          </Card>
        </div>
      </fieldset>
    </div>
  );
}
