"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  RefreshCw,
  Plus,
  Play,
  Pause,
  Trash2,
  CalendarClock,
  X,
} from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { useInvoiceDefaults } from "@/components/use-invoice-defaults";
import { documentPricing, DocumentPricing, PricingBreakdown, type DocumentAmounts } from "@/components/document-pricing";
import { CreationNotice, useDocumentCreation } from "@/components/document-creation";
import { formatMoney, lineTotal, toMinorUnits } from "@/lib/money";
import { percentFromBps } from "@/lib/invoice-tax";
import { emptyDiscount } from "@/lib/invoice-discount";
import { authService } from "@/lib/auth";
import { productService } from "@/lib/db/products";
import { getServerCustomers } from "@/lib/db/remote-cache";
import { useLocale, useTranslations } from "next-intl";

interface RecurringItem {
  id: string;
  productId: string | null;
  description: string;
  qty: number;
  unitPrice: number;
  product?: { id: string; name: string } | null;
}

interface RecurringInvoice extends DocumentAmounts {
  id: string;
  frequency: string;
  currencyCode: string;
  nextDueDate: string;
  dueDayOffset: number;
  isActive: boolean;
  lastGenerated: string | null;
  customer: { id: string; name: string };
  items: RecurringItem[];
}

interface Customer {
  id: string;
  name: string;
}

interface ProductOption {
  id: string;
  name: string;
  price: number;
  unit: string;
}


const FREQ_KEYS: Record<string, string> = {
  weekly: "frequencyWeekly",
  monthly: "frequencyMonthly",
  quarterly: "frequencyQuarterly",
  yearly: "frequencyYearly",
};

function formatDate(date: string): string {
  return new Date(date).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  });
}

export default function RecurringInvoicesPage() {
  const { business, user } = useAuth();
  if (!business || !user) return null;
  return <RecurringInvoices key={user.id + ":" + business.id} businessId={business.id} />;
}

function RecurringInvoices({ businessId }: { businessId: string }) {
  const { result, retry } = useInvoiceDefaults(businessId);
  const current = result?.data;
  const [defaults, setDefaults] = useState<typeof current>(null);
  const currency = defaults?.currency;
  const changed = !!(defaults && current && (defaults.currency.code !== current.currency.code ||
    defaults.currency.minorUnit !== current.currency.minorUnit || defaults.taxEnabled !== current.taxEnabled ||
    defaults.taxRateBps !== current.taxRateBps));
  const verified = !!current && !result?.offline && !changed;
  const en = useLocale() === "en";
  const t = useTranslations('recurring');
  const tc = useTranslations('common');
  const [recurring, setRecurring] = useState<RecurringInvoice[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Form state
  const [formCustomerId, setFormCustomerId] = useState("");
  const [formFrequency, setFormFrequency] = useState("monthly");
  const [formNextDueDate, setFormNextDueDate] = useState("");
  const [formDueDayOffset, setFormDueDayOffset] = useState(30);
  const [formItems, setFormItems] = useState<
    { description: string; qty: number; unitPrice: string; productId?: string }[]
  >([{ description: "", qty: 1, unitPrice: "0" }]);
  const [submitting, setSubmitting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [discount, setDiscount] = useState(emptyDiscount);
  const [rateOverride, setRateOverride] = useState<string | null>(null);
  const rate = rateOverride ?? (defaults ? percentFromBps(defaults.taxEnabled ? defaults.taxRateBps : 0) : "");
  const subtotal = currency ? formItems.reduce((sum, item) =>
    sum + lineTotal(item.qty, toMinorUnits(item.unitPrice, currency.minorUnit)), 0) : NaN;
  const pricing = documentPricing(subtotal, currency?.minorUnit ?? 0, discount, rate);

  const refresh = () => {
    setLoading(true);
    setRevision(n => n + 1);
  };
  const creation = useDocumentCreation("recurring-invoices", refresh);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const [response, customers, products] = await Promise.all([
          authService.fetchWithAuth("/recurring-invoices", { signal, cache: "no-store" }),
          getServerCustomers(),
          productService.getActiveServerProducts(),
        ]);
        if (!response.ok) throw new Error("Templates unavailable");
        const { data } = await response.json();
        if (signal.aborted) return;
        setRecurring(data);
        setCustomers(customers);
        setProducts(products);
      } catch {
        if (!signal.aborted) setError(t('loadError'));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [revision, t]);

  function openForm() {
    if (!current) return;
    // Prices and fixed discounts use the minor unit shown when the form opened.
    // Refresh independently so a reconnect cannot reinterpret those values.
    setDefaults(current);
    setProducts([]);
    refresh();
    retry();
  }

  function closeForm() {
    setDefaults(null);
    setFormCustomerId("");
    setFormFrequency("monthly");
    setFormNextDueDate("");
    setFormDueDayOffset(30);
    setDiscount(emptyDiscount);
    setRateOverride(null);
    setFormItems([{ description: "", qty: 1, unitPrice: "0" }]);
  }

  const handleCreate = async () => {
    if (submitting) return;
    if (!currency || !verified || !pricing.payload || !formCustomerId || !formNextDueDate ||
        formItems.length === 0 || formItems.some(item => item.qty < 0.01 || !item.description.trim())) {
      setError(t('validationError'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const customer = customers.find(c => c.id === formCustomerId);
      if (!customer) throw new Error("Customer unavailable");
      const saved = await creation.submit({
        customerId: formCustomerId,
        currencyCode: currency.code,
        ...pricing.payload,
        frequency: formFrequency,
        nextDueDate: formNextDueDate,
        dueDayOffset: formDueDayOffset,
        items: formItems.map((i) => ({
          description: i.description,
          qty: i.qty,
          unitPrice: toMinorUnits(i.unitPrice, currency.minorUnit),
          ...(i.productId && i.productId !== "__custom" ? { productId: i.productId } : {}),
        })),
      }, customer.name, pricing.total, currency.minorUnit);
      if (saved === false) throw new Error("Could not save");
      closeForm();
      if (saved) {
        setSuccess(t('createSuccess'));
        refresh();
      }
    } catch {
      setError(t('createError'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (id: string, isActive: boolean) => {
    try {
      await authService.fetchWithAuth(`/recurring-invoices/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !isActive }),
      });
      refresh();
    } catch {
      setError(t('toggleError'));
    }
  };

  const handleGenerate = async (rec: RecurringInvoice) => {
    setGenerating(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await authService.fetchWithAuth(
        `/recurring-invoices/${rec.id}/generate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scheduledFor: rec.nextDueDate }),
        },
      );
      if (res.ok) {
        setSuccess(t('generateSuccess'));
        refresh();
      } else {
        const err = await res.json();
        setError(err.message || t('generateError'));
      }
    } catch {
      setError(t('generateError'));
    } finally {
      setGenerating(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm(t('deleteConfirm'))) return;
    try {
      await authService.fetchWithAuth(`/recurring-invoices/${id}`, {
        method: "DELETE",
      });
      setSuccess(t('deleteSuccess'));
      refresh();
    } catch {
      setError(t('deleteError'));
    }
  };

  const addItem = () =>
    setFormItems([...formItems, { description: "", qty: 1, unitPrice: "0" }]);
  const removeItem = (idx: number) =>
    setFormItems(formItems.filter((_, i) => i !== idx));
  const updateItem = (idx: number, field: string, value: string | number) =>
    setFormItems(
      formItems.map((item, i) => (i === idx ? { ...item, [field]: value } : item)),
    );
  const selectProduct = (idx: number, productId: string) => {
    const product = products.find((p) => p.id === productId);
    if (product && currency) {
      setFormItems(
        formItems.map((item, i) =>
          i === idx
            ? {
                ...item,
                productId: product.id,
                description: product.name,
                unitPrice: String(product.price / 10 ** currency.minorUnit),
              }
            : item,
        ),
      );
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <CalendarClock className="h-6 w-6" /> {t('title')}
          </h1>
          <p className="text-muted-foreground">
            {t('subtitle')}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => { setError(null); refresh(); retry(); }}
            className="p-2 rounded-lg hover:bg-muted transition"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button
            disabled={submitting || creation.blocked || (!defaults && !current)}
            onClick={defaults ? closeForm : openForm}
            className="flex items-center gap-1 px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition text-sm font-medium"
          >
            <Plus className="h-4 w-4" /> {t('createRecurring')}
          </button>
        </div>
      </div>

      <CreationNotice creation={creation} label={recurring.find(rec => rec.id === creation.recordedId)?.customer.name} />

      {result && (!current || result.offline) && <div role="alert" className="space-y-2">
        <p>{t('loadError')}</p>
        <button type="button" className="min-h-11 underline" onClick={retry}>{tc('tryAgain')}</button>
      </div>}

      {/* Alerts */}
      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-600 text-sm flex justify-between items-center">
          {error}
          <button onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {success && (
        <div className="p-3 rounded-lg bg-green-50 dark:bg-green-900/20 text-green-600 text-sm flex justify-between items-center">
          {success}
          <button onClick={() => setSuccess(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Create Form */}
      {defaults && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">{t('createFormTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="recurring-customer" className="text-sm font-medium">{tc('customer')}</label>
                <select id="recurring-customer"
                  value={formCustomerId}
                  onChange={(e) => setFormCustomerId(e.target.value)}
                  className="w-full mt-1 rounded-lg border px-4 py-2 text-sm bg-background"
                >
                  <option value="">{t('customerPlaceholder')}</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-sm font-medium">{t('frequencyLabel')}</label>
                <select
                  value={formFrequency}
                  onChange={(e) => setFormFrequency(e.target.value)}
                  className="w-full mt-1 rounded-lg border px-4 py-2 text-sm bg-background"
                >
                  <option value="weekly">{t('frequencyWeekly')}</option>
                  <option value="monthly">{t('frequencyMonthly')}</option>
                  <option value="quarterly">{t('frequencyQuarterly')}</option>
                  <option value="yearly">{t('frequencyYearly')}</option>
                </select>
              </div>
              <div>
                <label className="text-sm font-medium">{t('startDateLabel')}</label>
                <input
                  type="date"
                  value={formNextDueDate}
                  onChange={(e) => setFormNextDueDate(e.target.value)}
                  className="w-full mt-1 rounded-lg border px-4 py-2 text-sm bg-background"
                />
              </div>
              <div>
                <label className="text-sm font-medium">{t('dueDayLabel')}</label>
                <input
                  type="number"
                  value={formDueDayOffset}
                  onChange={(e) => setFormDueDayOffset(Number(e.target.value))}
                  className="w-full mt-1 rounded-lg border px-4 py-2 text-sm bg-background"
                />
              </div>
            </div>

            {/* Items */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium">{t('itemsLabel')}</label>
                <button
                  onClick={addItem}
                  className="text-xs text-primary hover:underline"
                >
                  + {t('addItem')}
                </button>
              </div>
              <div className="space-y-2">
                {formItems.map((item, idx) => (
                  <div key={idx} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] items-center gap-2 md:flex">
                    <select
                      value={item.productId === "__custom" ? "__custom" : item.productId || ""}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === "__custom") {
                          // Manual input mode
                          setFormItems(
                            formItems.map((it, i) =>
                              i === idx
                                ? { ...it, productId: "__custom", description: "", unitPrice: "0" }
                                : it
                            )
                          );
                        } else if (val) {
                          selectProduct(idx, val);
                        } else {
                          setFormItems(
                            formItems.map((it, i) =>
                              i === idx
                                ? { ...it, productId: undefined, description: "", unitPrice: "0" }
                                : it
                            )
                          );
                        }
                      }}
                      aria-label={t('selectProduct')}
                      disabled={!verified || loading}
                      className="col-span-full min-h-11 w-full min-w-0 rounded-lg border px-3 py-2 text-sm bg-background md:w-48"
                    >
                      <option value="">{t('selectProduct')}</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} - {currency ? formatMoney(p.price, currency.code, currency.minorUnit) : "—"}
                        </option>
                      ))}
                      <option value="__custom">✏️ {t('manualInput')}</option>
                    </select>
                    <input
                      aria-label={t('descriptionPlaceholder')}
                      placeholder={t('descriptionPlaceholder')}
                      value={item.description}
                      onChange={(e) =>
                        updateItem(idx, "description", e.target.value)
                      }
                      className="col-span-full min-h-11 min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm bg-background"
                      readOnly={!!item.productId && item.productId !== "__custom"}
                    />
                    <input
                      type="number"
                      aria-label="Qty"
                      placeholder="Qty"
                      min={0.01}
                      step="any"
                      inputMode="decimal"
                      value={item.qty}
                      onChange={(e) =>
                        updateItem(idx, "qty", Number(e.target.value))
                      }
                      className="min-h-11 w-full min-w-0 rounded-lg border px-3 py-2 text-sm bg-background md:w-20"
                    />
                    <input
                      type="number"
                      min={0} step={currency ? 10 ** -currency.minorUnit : 1}
                      aria-label={t('pricePlaceholder')}
                      placeholder={t('pricePlaceholder')}
                      value={item.unitPrice}
                      onChange={(e) =>
                        updateItem(idx, "unitPrice", e.target.value)
                      }
                      className="min-h-11 w-full min-w-0 rounded-lg border px-3 py-2 text-sm bg-background md:w-32"
                      readOnly={!!item.productId && item.productId !== "__custom"}
                    />
                    {formItems.length > 1 && (
                      <button
                        onClick={() => removeItem(idx)}
                        className="p-2 text-red-500 hover:bg-red-50 rounded-lg"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {currency && <DocumentPricing pricing={pricing} currencyCode={currency.code} digits={currency.minorUnit}
              discount={discount} onDiscount={setDiscount} rate={rate} onRate={setRateOverride} totalLabel={tc('total')} />}
            {changed && <p role="alert" className="border-l-2 border-destructive pl-3 text-sm">
              {en ? "Business settings changed. These amounts still use the previous settings. Review them, then cancel and start a new schedule."
                : "Pengaturan usaha berubah. Nominal masih memakai pengaturan sebelumnya. Periksa isian, lalu pilih Batal dan buat jadwal baru."}
            </p>}
            <div className="flex justify-end gap-2">
              <button
                disabled={submitting}
                onClick={closeForm}
                className="px-4 py-2 rounded-lg border hover:bg-muted transition text-sm"
              >
                {tc('cancel')}
              </button>
              <button
                onClick={handleCreate}
                disabled={submitting || creation.blocked || !verified || !pricing.payload}
                className="px-6 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition text-sm font-medium"
              >
                {submitting ? t('saving') : tc('save')}
              </button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Recurring List */}
      {loading ? (
        <div className="flex items-center justify-center py-16">
          <RefreshCw className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      ) : recurring.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center text-muted-foreground">
            {t('noRecurring')}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          {recurring.map((rec) => {
            return (
              <Card
                key={rec.id}
                className={`${!rec.isActive ? "opacity-60" : ""} ${creation.recordedId === rec.id ? "ring-2 ring-primary" : ""}`}
              >
                <CardContent className="py-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="min-w-0 space-y-1 wrap-anywhere">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">
                          {rec.customer.name}
                        </span>
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                            rec.isActive
                              ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                              : "bg-gray-100 text-gray-500 dark:bg-gray-800"
                          }`}
                        >
                          {rec.isActive ? t('active') : t('inactive')}
                        </span>
                        <span className="inline-block rounded-full px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                          {t(FREQ_KEYS[rec.frequency] || rec.frequency)}
                        </span>
                      </div>
                      <PricingBreakdown document={rec} />
                      <p className="text-sm font-semibold">
                        {rec.items.length} item · {formatMoney(rec.total, rec.currencyCode)} {t('perInvoice')}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t('nextSchedule', { date: formatDate(rec.nextDueDate) })}
                        {rec.lastGenerated &&
                          ` • ${t('lastGenerated', { date: formatDate(rec.lastGenerated) })}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {rec.isActive && (
                        <button
                          disabled={generating}
                          onClick={() => handleGenerate(rec)}
                          className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 hover:bg-green-100 transition text-xs font-medium"
                        >
                          <Play className="h-3.5 w-3.5" /> Generate
                        </button>
                      )}
                      <button
                        onClick={() => handleToggle(rec.id, rec.isActive)}
                        className="p-1.5 rounded-lg hover:bg-muted transition"
                        title={rec.isActive ? t('deactivate') : t('activate')}
                      >
                        {rec.isActive ? (
                          <Pause className="h-4 w-4 text-yellow-500" />
                        ) : (
                          <Play className="h-4 w-4 text-green-500" />
                        )}
                      </button>
                      <button
                        onClick={() => handleDelete(rec.id)}
                        className="p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
