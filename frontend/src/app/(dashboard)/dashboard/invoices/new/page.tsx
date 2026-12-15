"use client";

import { useRef, useState } from "react";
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
import { ArrowLeft, Plus, Trash2, Save, HardDrive } from "lucide-react";
import { toast } from "sonner";
import { InvoiceCatalogPicker, type CatalogProduct } from "@/components/invoice-catalog-picker";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, lineTotal } from "@/lib/money";
import { useAuth } from "@/components/auth-provider";
import { useInvoiceDefaults } from "@/components/use-invoice-defaults";
import { InvoiceDiscountField } from "@/components/invoice-discount-field";
import { InvoiceTaxField } from "@/components/invoice-tax-field";
import { emptyDiscount, invoiceDiscount } from "@/lib/invoice-discount";
import { percentFromBps, percentToBps, taxInMinorUnits } from "@/lib/invoice-tax";

import { useLocalDraft } from "./local-draft";

export default function NewInvoicePage() {
  const { business, user } = useAuth();
  if (!business || !user) return null;
  const storageKey = `billku:invoice-new:v1:${user.id}:${business.id}`;
  return <NewInvoiceForm key={storageKey} storageKey={storageKey} businessId={business.id} />;
}

function NewInvoiceForm({ businessId, storageKey }: { businessId: string; storageKey: string }) {
  const t = useTranslations("invoiceNew");
  const common = useTranslations("common");
  const tax = useTranslations("settings.tax");
  const router = useRouter();
  const { result, retry } = useInvoiceDefaults(businessId);
  const { draft, status, write } = useLocalDraft(storageKey);
  const { customer, issueDate, dueDate, notes, overrideRate, unconfirmed } = draft;
  const discountInput = draft.discount ?? emptyDiscount;
  const hasPrices = draft.items.some(item => item.productId) || (discountInput.type === "amount" && discountInput.value !== "");
  const defaults = (unconfirmed || hasPrices ? draft.defaults : null) ?? result?.data;
  const currency = defaults?.currency ?? null;
  const currentCurrency = result?.data?.currency;
  const currencyChanged = !unconfirmed && currency && currentCurrency &&
    (currency.code !== currentCurrency.code || currency.minorUnit !== currentCurrency.minorUnit);
  const formatCurrency = (amount: number) => currency && Number.isSafeInteger(amount) ? formatMoney(amount, currency.code, currency.minorUnit) : "—";
  const [loading, setLoading] = useState(false);
  const sending = useRef(false);
  const [conflict, setConflict] = useState(false);
  const locked = loading || unconfirmed || status === "changed";
  const taxInput = overrideRate ?? (defaults ? percentFromBps(defaults.taxEnabled ? defaults.taxRateBps : 0) : "");
  const rateBps = overrideRate === null ? defaults?.taxRateBps ?? null : percentToBps(overrideRate);
  const enabled = overrideRate === null ? !!defaults?.taxEnabled : rateBps !== null && rateBps > 0;
  const items = draft.items.map(item => ({ ...item, total: lineTotal(Number(item.qty), item.unitPrice) }));

  function edit(changes: Partial<typeof draft>) {
    if (!locked) write({ ...draft, defaults: defaults ?? draft.defaults, ...changes });
  }

  function addItem() {
    edit({ items: [
      ...draft.items,
      {
        tempId: generateId(),
        productId: "",
        description: "",
        qty: "1",
        unitPrice: 0,
      },
    ] });
  }

  function selectProduct(tempId: string, product: CatalogProduct) {
    edit({ items: draft.items.map(item => item.tempId === tempId ? {
      ...item, productId: product.id, description: product.name, unitPrice: product.price,
    } : item) });
  }

  function updateQuantity(tempId: string, qty: string) {
    edit({ items: draft.items.map(item => item.tempId === tempId ? { ...item, qty } : item) });
  }

  function removeItem(tempId: string) {
    edit({ items: draft.items.filter(item => item.tempId !== tempId) });
  }

  const subtotal = items.reduce((sum, item) => sum + item.total, 0);
  const discount = invoiceDiscount(discountInput, subtotal, currency?.minorUnit ?? 0);
  const taxable = discount ? subtotal - discount.discountAmount : NaN;
  const taxAmount = rateBps !== null ? taxInMinorUnits(taxable, enabled ? rateBps : 0) : NaN;
  const total = taxable + taxAmount;

  const canSave = !loading && !conflict && !currencyChanged && status !== "changed" && result?.data && !result.offline &&
    rateBps !== null && Number.isSafeInteger(total);

  async function handleSubmit() {
    if (sending.current || !canSave || !currency || !defaults || !discount) return;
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

    // Persist before sending. A reload or lost reply must reuse the exact same request.
    if (!write({ ...draft, defaults, unconfirmed: true })) {
      toast.error(t("checkStorage"));
      return;
    }
    sending.current = true;
    try {
      setLoading(true);

      // Build server API payload
      const payload = {
        clientRequestId: draft.clientRequestId,
        customerId: customer.id,
        currencyCode: currency.code,
        issueDate,
        dueDate,
        notes,
        taxEnabled: enabled,
        taxRateBps: rateBps,
        // Keep the original payload hash when retrying a pre-discount draft.
        ...(discount.discountValue > 0 && { discountType: discount.discountType, discountValue: discount.discountValue }),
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
        if (res.status === 409) setConflict(true);
        else if (res.status < 500 && res.status !== 408) {
          write({ ...draft, defaults, unconfirmed: false });
          toast.error(t("failedCreate"));
        }
        return;
      }

      const saved = await res.json().catch(() => null);
      const id = saved?.data?.id ?? saved?.id;
      if (typeof id !== "string" || !id.trim()) {
        toast.warning(t("openDraftInList"));
        return;
      }

      write(null);
      toast.success(t("invoiceCreated"));
      router.replace(`/dashboard/invoices/${encodeURIComponent(id)}`);
    } catch {
      // Keep the pending snapshot. Only an explicit retry may contact the server.
    } finally {
      sending.current = false;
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

      {status !== "empty" && <div className="flex flex-wrap items-center justify-between gap-2 border-y border-dashed py-2 text-sm">
        <p role="status" className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
          <HardDrive aria-hidden className="size-4 shrink-0" />
          {t(status === "changed" ? "anotherTab" : status === "unavailable" ? "storageUnavailable" :
            status === "restored" ? "restored" : "localCopy")}
        </p>
        {status === "changed" ? <Button variant="outline" onClick={() => window.location.reload()}>{common("refresh")}</Button> :
          <Button type="button" variant="ghost" className="min-h-11" disabled={loading} onClick={() => {
            if (window.confirm(t(unconfirmed ? "discardUnconfirmed" : "discardConfirm")) && write(null)) setConflict(false);
          }}>{t("discard")}</Button>}
      </div>}
      {currencyChanged && <p role="alert" className="text-sm text-destructive">
        {t("currencyChanged", { code: currency.code })}
      </p>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Main Form */}
        <fieldset disabled={locked} className="min-w-0 lg:col-span-2 space-y-6">
          {/* Customer & Dates */}
          <Card>
            <CardHeader>
              <CardTitle>{t("invoiceInfo")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="customer">{t("customerLabel")}</Label>
                <InvoiceCatalogPicker id="customer" kind="customer" selectedId={customer?.id}
                  label={customer?.name} onChoose={({ id, name }) => edit({ customer: { id, name } })} />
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
              <Button size="sm" disabled={!currency || !currentCurrency || !!currencyChanged} onClick={addItem}>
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
                            disabled={!currency || !currentCurrency || !!currencyChanged} selectedId={item.productId} label={item.description}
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
                onChange={(e) => edit({ notes: e.target.value })}
                rows={3}
              />
            </CardContent>
          </Card>
        </fieldset>

        {/* Summary Sidebar */}
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>{t("summary")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("subtotal")}</span>
                <span>{formatCurrency(subtotal)}</span>
              </div>

              <fieldset disabled={locked} className="min-w-0 space-y-4">
                {currency && <InvoiceDiscountField value={discountInput} onChange={discount => edit({ discount })}
                  currencyCode={currency.code} invalid={Number.isSafeInteger(subtotal) && !discount}
                  amount={formatCurrency(discount?.discountAmount ?? NaN)} />}
                <InvoiceTaxField value={taxInput} onChange={overrideRate => edit({ overrideRate })} invalid={overrideRate !== null && rateBps === null}
                  amount={formatCurrency(taxAmount)} />
              </fieldset>
              {!result ? <p role="status" className="text-sm text-muted-foreground">{tax("loading")}</p> :
                !result.data ? <div className="space-y-1">
                  <p role="alert" className="text-sm">{tax("loadError")}</p>
                  <Button type="button" variant="outline" onClick={retry}>{common("tryAgain")}</Button>
                </div> : result.offline && <p role="status" className="text-sm text-muted-foreground">{tax("offlineInvoice")}</p>}
              {defaults && rateBps !== null && (discount || !Number.isSafeInteger(subtotal)) && !Number.isSafeInteger(total) &&
                <p role="alert" className="text-sm text-destructive">{tax("amountTooLarge")}</p>}

              <div className="border-t pt-4 flex justify-between font-bold text-lg">
                <span>Total</span>
                <span className="text-primary">
                  {formatCurrency(total)}
                </span>
              </div>

              {unconfirmed && !loading && (
                <div role="alert" className="space-y-1 text-sm">
                  <p>{t(conflict ? "requestConflict" : "saveUnconfirmed")}</p>
                  <Link href="/dashboard/invoices" target="_blank" rel="noopener" className="inline-flex min-h-11 items-center font-medium text-primary underline">
                    {t("checkInvoices")}
                  </Link>
                </div>
              )}
              <Button
                className="min-h-11 w-full"
                size="lg"
                onClick={handleSubmit}
                disabled={!canSave}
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
