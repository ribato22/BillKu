"use client";

import { useState } from "react";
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
import { ArrowLeft, Plus, Trash2, Save } from "lucide-react";
import { toast } from "sonner";
import { InvoiceCatalogPicker, type CatalogCustomer, type CatalogProduct } from "@/components/invoice-catalog-picker";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, lineTotal } from "@/lib/money";
import { useAuth } from "@/components/auth-provider";
import { useInvoiceDefaults } from "@/components/use-invoice-defaults";
import { InvoiceTaxField } from "@/components/invoice-tax-field";
import { percentFromBps, percentToBps, taxInMinorUnits } from "@/lib/invoice-tax";

interface LineItem {
  tempId: string;
  productId: string;
  description: string;
  qty: string;
  unitPrice: number;
  total: number;
}

export default function NewInvoicePage() {
  const { business } = useAuth();
  return business ? <NewInvoiceForm key={business.id} businessId={business.id} /> : null;
}

function NewInvoiceForm({ businessId }: { businessId: string }) {
  const t = useTranslations("invoiceNew");
  const common = useTranslations("common");
  const tax = useTranslations("settings.tax");
  const router = useRouter();
  const { result, retry } = useInvoiceDefaults(businessId);
  const defaults = result?.data;
  const currency = defaults?.currency ?? null;
  const formatCurrency = (amount: number) => currency && Number.isSafeInteger(amount) ? formatMoney(amount, currency.code, currency.minorUnit) : "—";
  const [loading, setLoading] = useState(false);
  const [saveUnconfirmed, setSaveUnconfirmed] = useState(false);

  const [customer, setCustomer] = useState<CatalogCustomer | null>(null);
  const [dates, setDates] = useState(() => {
    const now = Date.now();
    return { issueDate: jakartaDay.format(now), dueDate: jakartaDay.format(now + 30 * 86_400_000) };
  });
  const { issueDate, dueDate } = dates;
  const [notes, setNotes] = useState("");
  const [overrideRate, setOverrideRate] = useState<string | null>(null);
  const taxInput = overrideRate ?? (defaults ? percentFromBps(defaults.taxEnabled ? defaults.taxRateBps : 0) : "");
  const rateBps = overrideRate === null ? defaults?.taxRateBps ?? null : percentToBps(overrideRate);
  const enabled = overrideRate === null ? !!defaults?.taxEnabled : rateBps !== null && rateBps > 0;
  const [items, setItems] = useState<LineItem[]>([]);

  function addItem() {
    setItems([
      ...items,
      {
        tempId: generateId(),
        productId: "",
        description: "",
        qty: "1",
        unitPrice: 0,
        total: 0,
      },
    ]);
  }

  function selectProduct(tempId: string, product: CatalogProduct) {
    setItems(current => current.map(item => item.tempId === tempId ? {
      ...item, productId: product.id, description: product.name, unitPrice: product.price, total: lineTotal(Number(item.qty), product.price),
    } : item));
  }

  function updateQuantity(tempId: string, qty: string) {
    setItems(current => current.map(item => item.tempId === tempId ? { ...item, qty, total: lineTotal(Number(qty), item.unitPrice) } : item));
  }

  function removeItem(tempId: string) {
    setItems(items.filter((item) => item.tempId !== tempId));
  }

  function calculateSubtotal(): number {
    return items.reduce((sum, item) => sum + item.total, 0);
  }

  function calculateTax(): number {
    return rateBps !== null ? taxInMinorUnits(calculateSubtotal(), enabled ? rateBps : 0) : NaN;
  }

  function calculateTotal(): number {
    return calculateSubtotal() + calculateTax();
  }

  async function handleSubmit() {
    // Validation
    if (loading || !currency || result?.offline || rateBps === null || !Number.isSafeInteger(calculateTotal())) return;
    if (!customer) {
      toast.error(t("selectCustomer"));
      return;
    }
    if (items.length === 0) {
      toast.error(t("addMinOneItem"));
      return;
    }
    if (items.some((item) => !item.productId)) {
      toast.error(t("selectProductForAll"));
      return;
    }
    if (items.some(item => Number(item.qty) < 0.01)) {
      toast.error(common("invalidQuantity"));
      return;
    }

    try {
      setLoading(true);
      setSaveUnconfirmed(false);

      // Build server API payload
      const payload = {
        customerId: customer.id,
        currencyCode: currency.code,
        issueDate,
        dueDate,
        notes,
        taxEnabled: enabled,
        taxRateBps: rateBps,
        items: items.map((item) => ({
          productId: item.productId,
          description: item.description,
          qty: Number(item.qty),
          unitPrice: item.unitPrice,
        })),
      };

      const res = await authService.fetchWithAuth("/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        if (res.status >= 500 || res.status === 408) {
          setSaveUnconfirmed(true);
        } else {
          toast.error(t("failedCreate"));
        }
        setLoading(false);
        return;
      }

      const result = await res.json().catch(() => null);
      const id = result?.data?.id ?? result?.id;
      if (typeof id !== "string" || !id.trim()) {
        toast.warning(t("openDraftInList"));
        router.replace("/dashboard/invoices");
        return;
      }

      toast.success(t("invoiceCreated"));
      router.replace(`/dashboard/invoices/${encodeURIComponent(id)}`);
    } catch {
      setSaveUnconfirmed(true);
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button asChild variant="ghost" size="icon" className="size-11">
          <Link href="/dashboard/invoices" aria-label={common("back")}>
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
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
                    onChange={(e) => setDates({ ...dates, issueDate: e.target.value })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="dueDate">{t("dueDate")}</Label>
                  <Input
                    id="dueDate"
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDates({ ...dates, dueDate: e.target.value })}
                  />
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Line Items */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle>{t("lineItems")}</CardTitle>
              <Button size="sm" disabled={!currency} onClick={addItem}>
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
                          <InvoiceCatalogPicker kind="product" currency={currency}
                            disabled={!currency} selectedId={item.productId} label={item.description}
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
                              updateQuantity(item.tempId, e.target.value)
                            }
                            className="w-20 text-center"
                          />
                        </TableCell>
                        <TableCell className="text-right">
                          {formatCurrency(item.unitPrice)}
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          {formatCurrency(item.total)}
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
                <span>{formatCurrency(calculateSubtotal())}</span>
              </div>

              <InvoiceTaxField value={taxInput} onChange={setOverrideRate} invalid={overrideRate !== null && rateBps === null}
                amount={formatCurrency(calculateTax())} />
              {!result ? <p role="status" className="text-sm text-muted-foreground">{tax("loading")}</p> :
                !defaults ? <div className="space-y-1">
                  <p role="alert" className="text-sm">{tax("loadError")}</p>
                  <Button type="button" variant="outline" onClick={retry}>{common("tryAgain")}</Button>
                </div> : result.offline && <p role="status" className="text-sm text-muted-foreground">{tax("offlineInvoice")}</p>}
              {defaults && rateBps !== null && !Number.isSafeInteger(calculateTotal()) &&
                <p role="alert" className="text-sm text-destructive">{tax("amountTooLarge")}</p>}

              <div className="border-t pt-4 flex justify-between font-bold text-lg">
                <span>Total</span>
                <span className="text-primary">
                  {formatCurrency(calculateTotal())}
                </span>
              </div>

              {saveUnconfirmed && (
                <div role="alert" className="space-y-1 text-sm">
                  <p>{t("saveUnconfirmed")}</p>
                  <Link href="/dashboard/invoices" target="_blank" rel="noopener" className="inline-flex min-h-11 items-center font-medium text-primary underline">
                    {t("checkInvoices")}
                  </Link>
                </div>
              )}
              <Button
                className="min-h-11 w-full"
                size="lg"
                onClick={handleSubmit}
                disabled={loading || !currency || result?.offline || rateBps === null || !Number.isSafeInteger(calculateTotal())}
                aria-busy={loading}
              >
                <Save className="mr-2 h-4 w-4" />
                {loading ? t("saving") : t("saveInvoice")}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
