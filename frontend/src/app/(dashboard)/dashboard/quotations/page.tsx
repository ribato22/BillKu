"use client";

import { useRouter } from "next/navigation";
import { formatMoney, lineTotal, minorUnits, toMinorUnits } from "@/lib/money";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Plus, Trash2, FileCheck, ArrowRightLeft, Loader2,
  MoreHorizontal, Send, CheckCircle2, XCircle, Clock,
  Search, FileText, DollarSign, TrendingUp, Mail, MessageCircle, Link2,
} from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { rememberInvoiceDefaults } from "@/components/use-invoice-defaults";
import { documentPricing, DocumentPricing, PricingBreakdown, type DocumentAmounts } from "@/components/document-pricing";
import { CreationNotice, useDocumentCreation } from "@/components/document-creation";
import { discountFromStored, emptyDiscount } from "@/lib/invoice-discount";
import { percentFromBps } from "@/lib/invoice-tax";
import { useTranslations } from "next-intl";
import { jakartaDay } from "@/lib/jakarta-date";
import { ShareApproval } from "./share-approval";
import { ManageApprovalLinks, type ApprovalLinkSummary } from "./manage-approval-links";

interface QuotationItem {
  description: string;
  qty: number;
  unitPrice: number;
  total: number;
  productId?: string;
}

type DraftItem = Omit<QuotationItem, "unitPrice" | "total"> & { priceText: string };
interface Currency { code: string; minorUnit: number }

interface Quotation extends DocumentAmounts {
  id: string;
  quotationNumber: string;
  convertedInvoiceId?: string;
  contentVersion: number;
  acceptedAt?: string | null;
  approvalLinks?: ApprovalLinkSummary[];
  convertedWithApproval?: boolean;
  revisionOfId?: string | null;
  previousRevision?: { id: string; quotationNumber: string } | null;
  nextRevision?: { id: string; quotationNumber: string } | null;
  status: string;
  issueDate: string;
  validUntil: string;
  notes?: string;
  currencyCode: string;
  customer: { id: string; name: string; email?: string; phone?: string };
  items: QuotationItem[];
  createdAt: string;
}

interface Customer {
  id: string;
  name: string;
  email?: string;
}

interface Product {
  id: string;
  name: string;
  price: number;
  unit: string;
}

const STATUS_CONFIG: Record<string, {
  label: string;
  color: string;
  bg: string;
  border: string;
  icon: typeof FileText;
}> = {
  draft: {
    label: "statusDraft",
    color: "text-gray-700 dark:text-gray-300",
    bg: "bg-gray-100 dark:bg-gray-800",
    border: "border-gray-200 dark:border-gray-700",
    icon: FileText,
  },
  sent: {
    label: "statusSent",
    color: "text-blue-700 dark:text-blue-300",
    bg: "bg-blue-100 dark:bg-blue-900/30",
    border: "border-blue-200 dark:border-blue-700",
    icon: Send,
  },
  accepted: {
    label: "statusAccepted",
    color: "text-green-700 dark:text-green-300",
    bg: "bg-green-100 dark:bg-green-900/30",
    border: "border-green-200 dark:border-green-700",
    icon: CheckCircle2,
  },
  rejected: {
    label: "statusRejected",
    color: "text-red-700 dark:text-red-300",
    bg: "bg-red-100 dark:bg-red-900/30",
    border: "border-red-200 dark:border-red-700",
    icon: XCircle,
  },
  converted: {
    label: "statusConverted",
    color: "text-purple-700 dark:text-purple-300",
    bg: "bg-purple-100 dark:bg-purple-900/30",
    border: "border-purple-200 dark:border-purple-700",
    icon: ArrowRightLeft,
  },
};

function isExpired(validUntil: string, status: string): boolean {
  return (
    (status === "draft" || status === "sent") &&
    jakartaDay.format(new Date(validUntil)) < jakartaDay.format(new Date())
  );
}

export default function QuotationsPage() {
  const { business, user } = useAuth();
  if (!business || !user) return null;
  return <Quotations key={user.id + ":" + business.id} businessId={business.id} />;
}

function Quotations({ businessId }: { businessId: string }) {
  const router = useRouter();
  const [converting, setConverting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [defaultCurrency, setDefaultCurrency] = useState("IDR");
  const [defaultRate, setDefaultRate] = useState<string | null>(null);
  const [rate, setRate] = useState("");
  const [discount, setDiscount] = useState(emptyDiscount);
  const t = useTranslations('quotations');
  const approval = useTranslations('quotationApproval');
  const tc = useTranslations('common');
  const [quotations, setQuotations] = useState<Quotation[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Quotation | null>(null);
  const [viewing, setViewing] = useState<Quotation | null>(null);
  const revisionRequest = useRef<{ payload: string; id: string } | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const creation = useDocumentCreation("quotations", () => {
    setStatusFilter("all");
    setSearch("");
    void loadData();
  });
  const [sendDialogOpen, setSendDialogOpen] = useState(false);
  const [sendingQuotation, setSendingQuotation] = useState<Quotation | null>(null);
  const [managingLinks, setManagingLinks] = useState<Quotation | null>(null);
  const latestLink = sendingQuotation?.approvalLinks?.[0];
  const linkInactive = latestLink && latestLink.contentVersion === sendingQuotation?.contentVersion &&
    (latestLink.revokedAt || (latestLink.accessExpiresAt && Date.parse(latestLink.accessExpiresAt) <= Date.now()));
  const [formData, setFormData] = useState({
    currencyCode: "IDR",
    customerId: "",
    issueDate: new Date().toISOString().split("T")[0],
    validUntil: "",
    notes: "",
    items: [{ description: "", qty: 1, priceText: "" }] as DraftItem[],
  });

  const digitsFor = (code: string) => currencies.find(c => c.code === code)?.minorUnit ?? minorUnits(code);
  const formDigits = digitsFor(formData.currencyCode);
  const formPrices = formData.items.map(item => toMinorUnits(item.priceText.replace(",", "."), formDigits));
  const formAmounts = formData.items.map((item, idx) => lineTotal(item.qty, formPrices[idx]));
  const pricing = documentPricing(formAmounts.reduce((sum, amount) => sum + amount, 0), formDigits, discount, rate);
  const money = (value: number | string, code: string) => formatMoney(value, code, digitsFor(code));

  useEffect(() => {
    void loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId]);

  async function loadData() {
    try {
      setLoading(true);
      const [qRes, cRes, pRes, currencyRes, businessRes] = await Promise.all([
        authService.fetchWithAuth("/quotations"),
        authService.fetchWithAuth("/customers"),
        authService.fetchWithAuth("/products"),
        authService.fetchWithAuth("/business/currencies"),
        authService.fetchWithAuth("/business", { cache: "no-store" }),
      ]);
      if (![qRes, cRes, pRes, currencyRes, businessRes].every(res => res.ok)) throw new Error("Load failed");
      setCurrencies((await currencyRes.json()).data);
      const defaults = rememberInvoiceDefaults((await businessRes.json()).data, businessId);
      setDefaultCurrency(defaults.currency.code);
      setDefaultRate(percentFromBps(defaults.taxEnabled ? defaults.taxRateBps : 0));
      const qData = await qRes.json();
      const cData = await cRes.json();
      const pData = await pRes.json();
      setQuotations(qData.data || []);
      setCustomers(cData.data || cData.data?.customers || []);
      // Deduplicate products by name (DB may have duplicates with different IDs)
      const rawProducts = pData.data || [];
      const seenNames = new Set<string>();
      const uniqueProducts = rawProducts.filter((p: Product) => {
        if (seenNames.has(p.name)) return false;
        seenNames.add(p.name);
        return true;
      });
      setProducts(uniqueProducts);
    } catch (error) {
      setDefaultRate(null);
      console.error("Failed to load:", error);
      toast.error(t('loadError'));
    } finally {
      setLoading(false);
    }
  }

  function openCreateDialog() {
    if (defaultRate === null || creation.blocked) return;
    setEditing(null);
    setDiscount(emptyDiscount);
    setRate(defaultRate);
    setFormData({
      currencyCode: defaultCurrency,
      customerId: "",
      issueDate: new Date().toISOString().split("T")[0],
      validUntil: new Date(Date.now() + 30 * 86400000).toISOString().split("T")[0],
      notes: "",
      items: [{ description: "", qty: 1, priceText: "" }],
    });
    setIsDialogOpen(true);
  }

  function openEditor(q: Quotation) {
    setEditing(q);
    revisionRequest.current = null;
    const digits = digitsFor(q.currencyCode);
    setDiscount(discountFromStored(q.discountType, q.discountValue, digits));
    setRate(percentFromBps(q.taxEnabled ? q.taxRateBps : 0));
    setFormData({
      currencyCode: q.currencyCode, customerId: q.customer.id,
      issueDate: q.issueDate.slice(0, 10), validUntil: q.validUntil.slice(0, 10), notes: q.notes ?? "",
      items: q.items.map(item => {
        const price = String(item.unitPrice).padStart(digits + 1, "0");
        return { productId: item.productId ?? undefined, description: item.description, qty: Number(item.qty),
          priceText: digits ? price.slice(0, -digits) + "." + price.slice(-digits) : price };
      }),
    });
    setIsDialogOpen(true);
  }

  function addItem() {
    setFormData({
      ...formData,
      items: [...formData.items, { description: "", qty: 1, priceText: "" }],
    });
  }

  function removeItem(idx: number) {
    setFormData({
      ...formData,
      items: formData.items.filter((_, i) => i !== idx),
    });
  }

  function updateItem(idx: number, field: keyof DraftItem, value: string | number) {
    const items = [...formData.items];
    items[idx] = { ...items[idx], [field]: value };
    setFormData({ ...formData, items });
  }

  function selectProduct(idx: number, productId: string) {
    if (productId === "__custom") {
      const items = [...formData.items];
      items[idx] = { ...items[idx], productId: undefined, description: "", priceText: "" };
      setFormData({ ...formData, items });
      return;
    }
    const product = products.find((p) => p.id === productId);
    if (!product) return;
    const items = [...formData.items];
    items[idx] = {
      ...items[idx],
      productId: product.id,
      description: product.name,
      priceText: String(Number(product.price) / 10 ** formDigits),
    };
    setFormData({ ...formData, items });
  }

  async function handleSubmit() {
    if (!formData.customerId) {
      toast.error(t('customerRequired'));
      return;
    }
    if (formData.items.some((i) => !i.description)) {
      toast.error(t('itemsRequired'));
      return;
    }

    if (!pricing.payload || formData.items.some(i => i.qty < 0.01)) {
      toast.error(t('invalidAmount'));
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      const payload = {
        ...formData,
        ...pricing.payload,
        items: formData.items.map(({ productId, description, qty }, idx) => ({
          description, qty, unitPrice: formPrices[idx],
          ...(productId && productId !== "__custom" ? { productId } : {}),
        })),
      };
      if (!editing) {
        const customer = customers.find(c => c.id === formData.customerId);
        if (!customer) throw new Error("Customer unavailable");
        const saved = await creation.submit(payload, customer.name, pricing.total, formDigits);
        if (saved === false) throw new Error("Could not save");
        setIsDialogOpen(false);
        if (saved) {
          toast.success(t("createSuccess"));
          void loadData();
        }
        return;
      }
      const revising = editing.status === "accepted";
      const url = `/quotations/${editing.id}${revising ? "/revisions" : ""}`;
      let body = JSON.stringify(payload);
      if (revising) {
        if (revisionRequest.current?.payload !== body) revisionRequest.current = { payload: body, id: crypto.randomUUID() };
        body = JSON.stringify({ ...payload, requestId: revisionRequest.current.id });
      } else {
        body = JSON.stringify({ ...payload, expectedVersion: editing.contentVersion });
      }
      const res = await authService.fetchWithAuth(url, {
        method: revising ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (res.status === 409) {
        toast.error(t('stale')); setIsDialogOpen(false); await loadData(); return;
      }
      if (!res.ok) throw new Error("Failed");
      toast.success(t(revising ? 'revisionSaved' : 'editSaved'));
      setIsDialogOpen(false);
      loadData();
    } catch (error) {
      console.error(error);
      toast.error(t('createError'));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(q: Quotation) {
    if (!confirm(t('deleteConfirm', { number: q.quotationNumber }))) return;
    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed");
      toast.success(t('deleteSuccess'));
      loadData();
    } catch {
      toast.error(t('deleteError'));
    }
  }

  async function handleStatusChange(q: Quotation, newStatus: string) {
    const labels: Record<string, string> = {
      sent: t('actionSend'),
      accepted: t('actionAccept'),
      rejected: t('actionReject'),
    };
    const label = labels[newStatus] || newStatus;
    const confirmation = newStatus === 'accepted'
      ? t('confirmApproval', { number: q.quotationNumber, amount: money(q.total, q.currencyCode) })
      : t('statusChangeConfirm', { action: label, number: q.quotationNumber });
    if (!confirm(confirmation)) return;

    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus, expectedVersion: q.contentVersion }),
      });
      if (res.status === 409) { toast.error(t('stale')); await loadData(); return; }
      if (!res.ok) throw new Error("Failed");
      toast.success(t('statusChangeSuccess', { action: label.toLowerCase() }));
      loadData();
    } catch {
      toast.error(t('statusChangeError'));
    }
  }

  function openSendDialog(q: Quotation) {
    setSendingQuotation(q);
    setSendDialogOpen(true);
  }

  async function handleSendViaEmail(q: Quotation) {
    if (!q.customer?.email) {
      toast.error(t('sendDialog.noEmail'));
      return;
    }
    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}/send-email`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion: q.contentVersion }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed");
      }
      const result = (await res.json()).data;
      if (!result?.success) throw new Error(result?.error || t('sendDialog.sendError'));
      toast.success(t('sendDialog.emailSuccess'));
      setSendDialogOpen(false);
      loadData();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : t('sendDialog.sendError');
      toast.error(msg);
    }
  }

  async function handleSendViaWhatsApp(q: Quotation) {
    if (!q.customer?.phone) {
      toast.error(t('sendDialog.noPhone'));
      return;
    }
    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}/send-whatsapp`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion: q.contentVersion }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed");
      }
      const result = await res.json().catch(() => ({ data: {} }));
      const data = result.data || {};
      if (data.success) {
        toast.success(t('sendDialog.whatsappSuccess'));
      } else {
        toast.error(
          t('sendDialog.whatsappError', { error: data.error || t('sendDialog.whatsappDefaultError') }),
          { duration: 8000 }
        );
      }
      setSendDialogOpen(false);
      loadData();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : t('sendDialog.sendError');
      toast.error(msg);
    }
  }

  async function handleSendViaBoth(q: Quotation) {
    if (!q.customer?.email && !q.customer?.phone) {
      toast.error(t('sendDialog.noContact'));
      return;
    }
    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}/send-both`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion: q.contentVersion }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed");
      }
      const result = await res.json().catch(() => ({ data: {} }));
      const data = result.data || {};
      const msgs: string[] = [];
      if (data.email?.success) msgs.push("Email ✓");
      else msgs.push("Email ✗");
      if (data.whatsapp?.success) msgs.push("WhatsApp ✓");
      else msgs.push("WhatsApp ✗");
      toast.success(t('sendDialog.bothResult', { results: msgs.join(', ') }));
      setSendDialogOpen(false);
      loadData();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : t('sendDialog.sendError');
      toast.error(msg);
    }
  }

  async function handleConvert(q: Quotation) {
    if (converting || !confirm(t('convertConfirm', { number: q.quotationNumber }))) return;
    setConverting(q.id);
    try {
      const res = await authService.fetchWithAuth(`/quotations/${q.id}/convert`, {
        method: "POST",
      });
      if (!res.ok) throw new Error("Failed");
      const { data } = await res.json();
      setQuotations(rows => rows.map(row => row.id === q.id ? { ...row, status: "converted", convertedInvoiceId: data.id } : row));
      toast.success(t('convertSuccess'));
      router.push(`/dashboard/invoices/${data.id}`);
    } catch {
      toast.error(t('convertError'));
    } finally {
      setConverting(null);
    }
  }

  function getStatusBadge(status: string) {
    const config = STATUS_CONFIG[status] || STATUS_CONFIG.draft;
    const Icon = config.icon;
    return (
      <Badge variant="outline" className={`${config.bg} ${config.color} ${config.border} gap-1`}>
        <Icon className="h-3 w-3" />
        {t(config.label)}
      </Badge>
    );
  }

  // Filtered + searched quotations
  const filtered = quotations.filter((q) => {
    const matchStatus = statusFilter === "all" || q.status === statusFilter;
    const matchSearch = !search ||
      q.quotationNumber.toLowerCase().includes(search.toLowerCase()) ||
      q.customer?.name?.toLowerCase().includes(search.toLowerCase());
    return matchStatus && matchSearch;
  });

  // Stats
  function totalsByCurrency(rows: Quotation[]) {
    const totals = new Map<string, bigint>();
    for (const q of rows) totals.set(q.currencyCode, (totals.get(q.currencyCode) ?? BigInt(0)) + BigInt(q.total));
    if (!totals.size) totals.set(defaultCurrency, BigInt(0));
    return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([code, total]) => money(String(total), code)).join(" · ");
  }
  const current = quotations.filter(q => !q.nextRevision);
  const accepted = current.filter(q => q.status === "accepted" || (q.status === "converted" && q.convertedWithApproval));
  const totalValue = totalsByCurrency(current);
  const acceptedValue = totalsByCurrency(accepted);
  const approvalRate = current.length > 0
    ? Math.round(
        (accepted.length / current.length) *
          100,
      )
    : 0;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">{t('loadingData')}</p>
        </div>
      </div>
    );
  }

  if (defaultRate === null) return <div role="alert" className="space-y-3">
    <p>{t('loadError')}</p>
    <Button variant="outline" onClick={loadData}>{tc('tryAgain')}</Button>
  </div>;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t('title')}</h1>
          <p className="text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button disabled={creation.blocked} onClick={openCreateDialog}>
              <Plus className="mr-2 h-4 w-4" /> {t('createQuotation')}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto grid-cols-1 p-4 sm:p-6">
            <DialogHeader>
              <DialogTitle>{t(editing?.status === 'accepted' ? 'createRevision' : editing ? 'editDraft' : 'newQuotation')}</DialogTitle>
              <DialogDescription>{editing?.status === 'accepted' ? t('revisionDescription', { number: editing.quotationNumber }) : editing ? editing.quotationNumber : t('newQuotationDesc')}</DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 grid-cols-1 gap-4 py-4 [&_button[role=combobox]]:max-w-full">
              <div className="space-y-2">
                <Label>{t('selectCustomer')}</Label>
                <Select value={formData.customerId} onValueChange={(v) => setFormData({ ...formData, customerId: v })}>
                  <SelectTrigger><SelectValue placeholder={t('selectCustomerPlaceholder')} /></SelectTrigger>
                  <SelectContent>
                    {customers.map((c) => (
                      <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="quotation-currency">{t('currency')}</Label>
                <Select value={formData.currencyCode} onValueChange={code => {
                  if (code === formData.currencyCode) return;
                  if (discount.type === "amount") setDiscount(emptyDiscount);
                  setFormData({
                    ...formData, currencyCode: code, items: formData.items.map(item => ({ ...item, priceText: "", productId: undefined })),
                  });
                }}>
                  <SelectTrigger id="quotation-currency"><SelectValue /></SelectTrigger>
                  <SelectContent>{currencies.map(c => <SelectItem key={c.code} value={c.code}>{c.code}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>{t('dateLabel')}</Label>
                  <Input type="date" value={formData.issueDate}
                    onChange={(e) => setFormData({ ...formData, issueDate: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label>{t('validUntilLabel')}</Label>
                  <Input type="date" value={formData.validUntil}
                    onChange={(e) => setFormData({ ...formData, validUntil: e.target.value })} />
                </div>
              </div>
              <div className="space-y-2">
                <Label>{t('notesLabel')}</Label>
                <Input placeholder={t('notesPlaceholder')} value={formData.notes}
                  onChange={(e) => setFormData({ ...formData, notes: e.target.value })} />
              </div>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label className="text-base font-semibold">{t('quotationItems')}</Label>
                  <Button type="button" variant="outline" size="sm" onClick={addItem}>
                    <Plus className="mr-1 h-3 w-3" /> {t('addItem')}
                  </Button>
                </div>
                {formData.items.map((item, idx) => (
                  <div key={idx} className="space-y-2 rounded-lg border p-3">
                    <div className="space-y-1">
                      <Label className="text-xs text-muted-foreground">{t('selectFromProducts')}</Label>
                      <Select value={item.productId || ""} onValueChange={(v) => selectProduct(idx, v)}>
                        <SelectTrigger><SelectValue placeholder={t('selectProductPlaceholder')} /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__custom">{t('manualInput')}</SelectItem>
                          {(formData.currencyCode === defaultCurrency ? products : [])
                            .filter((p) => {
                              const usedIds = formData.items
                                .filter((_, i) => i !== idx)
                                .map((it) => it.productId)
                                .filter(Boolean);
                              return !usedIds.includes(p.id);
                            })
                            .map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name} — {money(Number(p.price), defaultCurrency)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="grid grid-cols-12 gap-2 items-end">
                      <div className="col-span-12 sm:col-span-5">
                        <Input placeholder={t('descriptionPlaceholder')} value={item.description}
                          onChange={(e) => updateItem(idx, "description", e.target.value)} />
                      </div>
                      <div className="col-span-4 sm:col-span-2">
                        <Input type="number" min={0.01} step="any" inputMode="decimal" placeholder={t('qtyPlaceholder')} value={item.qty}
                          onChange={(e) => updateItem(idx, "qty", Number(e.target.value))} />
                      </div>
                      <div className="col-span-6 sm:col-span-4">
                        <Input type="text" inputMode="decimal" placeholder={t('unitPricePlaceholder')}
                          value={item.priceText}
                          onChange={(e) => updateItem(idx, "priceText", e.target.value)} />
                      </div>
                      <div className="col-span-2 sm:col-span-1">
                        <Button type="button" variant="ghost" size="icon" onClick={() => removeItem(idx)}
                          disabled={formData.items.length === 1}>
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </div>
                    {item.qty > 0 && formPrices[idx] > 0 && Number.isSafeInteger(formAmounts[idx]) && (
                      <div className="text-xs text-muted-foreground text-right">
                        {t('subtotal')}: {money(formAmounts[idx], formData.currencyCode)}
                      </div>
                    )}
                  </div>
                ))}
                <DocumentPricing pricing={pricing} currencyCode={formData.currencyCode} digits={formDigits}
                  discount={discount} onDiscount={setDiscount} rate={rate} onRate={setRate} totalLabel={t('totalQuotation')} />
              </div>
            </div>
            {!editing && creation.blocked && <CreationNotice creation={creation} />}
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsDialogOpen(false)}>{tc('cancel')}</Button>
              <Button disabled={saving || !pricing.payload || (!editing && creation.blocked)} onClick={handleSubmit}>{t(editing?.status === 'accepted' ? 'saveRevision' : editing ? 'saveChanges' : 'createQuotation')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <CreationNotice creation={creation} label={quotations.find(q => q.id === creation.recordedId)?.quotationNumber} />

      {/* Summary Cards */}
      <div className="bk-summary bk-paper grid gap-px overflow-hidden sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('totalQuotations')}</CardTitle>
            <FileCheck className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{current.length}</div>
            <p className="text-xs text-muted-foreground mt-1">
              {quotations.filter((q) => q.status === "draft").length} draft,{" "}
              {quotations.filter((q) => q.status === "sent").length} terkirim
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('totalValue')}</CardTitle>
            <DollarSign className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="bk-amount text-2xl font-bold">{totalValue}</div>
            <p className="text-xs text-muted-foreground mt-1">{t('allActive')}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('acceptedValue')}</CardTitle>
            <CheckCircle2 className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="bk-amount text-2xl font-bold text-primary">{acceptedValue}</div>
            <p className="text-xs text-muted-foreground mt-1">
              {accepted.length} penawaran
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('approvalRate')}</CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="bk-amount text-2xl font-bold">{approvalRate}%</div>
            <p className="text-xs text-muted-foreground mt-1">{t('acceptedSlashTotal')}</p>
          </CardContent>
        </Card>
      </div>

      {/* Search & Filter */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder={t('searchPlaceholder')}
            className="pl-10"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-[180px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('allStatus')}</SelectItem>
            <SelectItem value="draft">{t('statusDraft')}</SelectItem>
            <SelectItem value="sent">{t('statusSent')}</SelectItem>
            <SelectItem value="accepted">{t('statusAccepted')}</SelectItem>
            <SelectItem value="rejected">{t('statusRejected')}</SelectItem>
            <SelectItem value="converted">{t('statusConverted')}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Quotation Table */}
      <Card>
        <CardContent className="p-0">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <FileCheck className="h-12 w-12 text-muted-foreground/30" />
              <h3 className="mt-4 text-lg font-semibold">
                {quotations.length === 0 ? t('noQuotations') : t('noMatching')}
              </h3>
              <p className="text-muted-foreground text-sm mt-1">
                {quotations.length === 0
                  ? t('createFirst')
                  : t('tryChangeFilter')}
              </p>
              {quotations.length === 0 && (
                <Button className="mt-4" disabled={creation.blocked} onClick={openCreateDialog}>
                  <Plus className="mr-2 h-4 w-4" /> {t('createQuotation')}
                </Button>
              )}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('quotationNumber')}</TableHead>
                  <TableHead>{tc('customer')}</TableHead>
                  <TableHead>{t('dateLabel')}</TableHead>
                  <TableHead>{t('validColumn')}</TableHead>
                  <TableHead>{tc('status')}</TableHead>
                  <TableHead className="text-right">{tc('total')}</TableHead>
                  <TableHead className="w-[80px]">{tc('actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((q) => {
                  const expired = isExpired(q.validUntil, q.status);
                  const total = q.total;

                  return (
                    <TableRow key={q.id} className={creation.recordedId === q.id ? "bg-secondary" : expired ? "bg-red-50/30 dark:bg-red-950/10" : ""}>
                      <TableCell>
                        <span className="bk-code font-medium">{q.quotationNumber}</span>
                        {q.previousRevision && <span className="block text-xs text-muted-foreground">{t('revisionOf', { number: q.previousRevision.quotationNumber })}</span>}
                        {q.nextRevision && <span className="block text-xs text-muted-foreground">{t('replacedBy', { number: q.nextRevision.quotationNumber })}</span>}
                      </TableCell>
                      <TableCell>
                        <div>
                          <span className="font-medium">{q.customer?.name || "-"}</span>
                          {q.customer?.email && (
                            <span className="block text-xs text-muted-foreground">{q.customer.email}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-sm">
                        {new Date(q.issueDate).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <span className={`text-sm ${expired ? "text-red-600 font-medium" : ""}`}>
                            {new Date(q.validUntil).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })}
                          </span>
                          {expired && (
                            <Badge variant="destructive" className="text-[10px] px-1 py-0">
                              <Clock className="h-2.5 w-2.5 mr-0.5" /> Expired
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>{getStatusBadge(q.status)}</TableCell>
                      <TableCell className="text-right">
                        <span className="font-mono font-medium">
                          {money(total, q.currencyCode)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <DropdownMenu modal={false}>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('actionsFor', { number: q.quotationNumber })}>
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-48">
                            <DropdownMenuItem onClick={() => setViewing(q)}>{t('viewTerms')}</DropdownMenuItem>
                            {!q.nextRevision && (q.status === "accepted" || q.status === "draft" || q.status === "sent" || q.status === "rejected") && (
                              <DropdownMenuItem onClick={() => openEditor(q)}>{t(q.status === "accepted" ? 'createRevision' : 'editDraft')}</DropdownMenuItem>
                            )}
                            {q.convertedInvoiceId && (
                              <DropdownMenuItem onClick={() => router.push(`/dashboard/invoices/${q.convertedInvoiceId}`)}>
                                <FileText className="mr-2 h-4 w-4" /> {t('openInvoice')}
                              </DropdownMenuItem>
                            )}
                            {/* Status transitions based on current status */}
                            {!q.nextRevision && (q.status === "draft" || q.status === "sent") && (
                              <DropdownMenuItem onClick={() => openSendDialog(q)}>
                                <Send className="mr-2 h-4 w-4 text-blue-600" /> {t('sendToCustomer')}
                              </DropdownMenuItem>
                            )}
                            {!!q.approvalLinks?.length && (
                              <DropdownMenuItem onClick={() => setManagingLinks(q)}>
                                <Link2 className="mr-2 h-4 w-4" /> {approval('manage')}
                              </DropdownMenuItem>
                            )}
                            {!expired && (q.status === "sent" || q.status === "draft") && (
                              <>
                                <DropdownMenuItem onClick={() => handleStatusChange(q, "accepted")}>
                                  <CheckCircle2 className="mr-2 h-4 w-4 text-green-600" /> {t('markAccepted')}
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => handleStatusChange(q, "rejected")}>
                                  <XCircle className="mr-2 h-4 w-4 text-red-600" /> {t('markRejected')}
                                </DropdownMenuItem>
                              </>
                            )}
                            {!q.nextRevision && (q.status === "accepted" || (!q.revisionOfId && (q.status === "sent" || q.status === "draft"))) && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem disabled={Boolean(converting)} onClick={() => handleConvert(q)}>
                                  <ArrowRightLeft className="mr-2 h-4 w-4 text-purple-600" /> {t('convertToInvoice')}
                                </DropdownMenuItem>
                              </>
                            )}
                            {!q.approvalLinks?.length && !q.nextRevision && !q.revisionOfId && q.status !== 'accepted' && q.status !== 'converted' && <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              onClick={() => handleDelete(q)}
                            >
                              <Trash2 className="mr-2 h-4 w-4" /> {tc('delete')}
                            </DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {viewing && <Dialog open onOpenChange={open => { if (!open) setViewing(null); }}>
        <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{viewing.quotationNumber}</DialogTitle>
            <DialogDescription>{viewing.customer.name} · {viewing.currencyCode}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {getStatusBadge(viewing.status)}
            {viewing.approvalLinks?.[0]?.contentVersion === viewing.contentVersion && viewing.approvalLinks[0].decidedAt
              ? <p className="text-sm text-muted-foreground">{approval(
                viewing.approvalLinks[0].decisionSource === 'customer_link' ? 'customerDecidedOn' :
                  viewing.approvalLinks[0].decisionSource === 'staff' ? 'staffDecidedOn' : 'decidedOn',
                { date: new Date(viewing.approvalLinks[0].decidedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) })}</p>
              : viewing.acceptedAt && <p className="text-sm text-muted-foreground">{t('acceptedOn', { date: new Date(viewing.acceptedAt).toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" }) })}</p>}
            <p className="text-sm">{t('validUntilLabel')} · {viewing.validUntil.slice(0, 10)}</p>
            {viewing.nextRevision && <p className="text-sm">{t('replacedBy', { number: viewing.nextRevision.quotationNumber })}</p>}
          </div>
          <ul className="divide-y rounded-md border px-3">
            {viewing.items.map((item, index) => <li key={index} className="flex items-baseline justify-between gap-3 py-3 text-sm">
              <div className="min-w-0"><div className="break-words">{item.description}</div><div className="text-muted-foreground">{Number(item.qty)} × {money(item.unitPrice, viewing.currencyCode)}</div></div>
              <span className="shrink-0 font-mono">{money(item.total, viewing.currencyCode)}</span>
            </li>)}
          </ul>
          <PricingBreakdown document={viewing} digits={digitsFor(viewing.currencyCode)} />
          <div className="flex flex-wrap justify-between font-semibold"><span>{tc('total')}</span><span>{money(viewing.total, viewing.currencyCode)}</span></div>
          {viewing.notes && <p className="whitespace-pre-wrap text-sm">{viewing.notes}</p>}
        </DialogContent>
      </Dialog>}

      {managingLinks && <ManageApprovalLinks quotation={managingLinks}
        onClose={() => { setManagingLinks(null); void loadData(); }} />}

      {/* Send Dialog */}
      <Dialog open={sendDialogOpen} onOpenChange={open => {
        setSendDialogOpen(open);
        if (!open) void loadData();
      }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('sendDialog.title')}</DialogTitle>
            <DialogDescription>
              {t('sendDialog.description', { number: sendingQuotation?.quotationNumber || '' })}
            </DialogDescription>
          </DialogHeader>
          {sendingQuotation && (
            <div className="space-y-4 py-4">
              {/* Quotation Summary */}
              <div className="rounded-lg border p-4 bg-muted/50 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('sendDialog.customerLabel')}</span>
                  <span className="font-medium">{sendingQuotation.customer?.name}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('sendDialog.totalLabel')}</span>
                  <span className="font-bold">{money(sendingQuotation.total, sendingQuotation.currencyCode)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('sendDialog.validUntilLabel')}</span>
                  <span>{new Date(sendingQuotation.validUntil).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}</span>
                </div>
              </div>

              {/* Send Methods */}
              {linkInactive ? <div className="grid gap-3">
                <p className="text-sm text-muted-foreground">{approval(latestLink.revokedAt ? "revokedHint" : "linkStatus.expired")}</p>
                <Button type="button" onClick={() => { setSendDialogOpen(false); setManagingLinks(sendingQuotation); }}>
                  {approval("manage")}
                </Button>
              </div> : <div className="grid min-w-0 gap-3">
                <ShareApproval key={sendingQuotation.id + "-" + sendingQuotation.contentVersion}
                  id={sendingQuotation.id} version={sendingQuotation.contentVersion}
                  onConflict={() => { setSendDialogOpen(false); toast.error(approval("linkChanged")); void loadData(); }} />
                <Button
                  variant="outline"
                  className="h-auto p-4 justify-start gap-4 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-900 dark:hover:bg-blue-950/30 dark:hover:text-blue-100"
                  onClick={() => handleSendViaEmail(sendingQuotation)}
                >
                  <div className="rounded-full bg-blue-100 dark:bg-blue-900/50 p-2">
                    <Mail className="h-5 w-5 text-blue-600" />
                  </div>
                  <div className="text-left">
                    <div className="font-semibold text-foreground">{t('sendDialog.viaEmail')}</div>
                    <div className="text-xs text-muted-foreground">
                      {sendingQuotation.customer?.email
                        ? sendingQuotation.customer.email
                        : t('sendDialog.noEmail')}
                    </div>
                  </div>
                </Button>

                <Button
                  variant="outline"
                  className="h-auto p-4 justify-start gap-4 hover:bg-green-50 hover:border-green-300 hover:text-green-900 dark:hover:bg-green-950/30 dark:hover:text-green-100"
                  onClick={() => handleSendViaWhatsApp(sendingQuotation)}
                >
                  <div className="rounded-full bg-green-100 dark:bg-green-900/50 p-2">
                    <MessageCircle className="h-5 w-5 text-green-600" />
                  </div>
                  <div className="text-left">
                    <div className="font-semibold text-foreground">{t('sendDialog.viaWhatsApp')}</div>
                    <div className="text-xs text-muted-foreground">{sendingQuotation.customer?.phone || t('sendDialog.noPhone')}</div>
                  </div>
                </Button>

                <Button
                  variant="outline"
                  className="h-auto p-4 justify-start gap-4 hover:bg-purple-50 hover:border-purple-300 hover:text-purple-900 dark:hover:bg-purple-950/30 dark:hover:text-purple-100"
                  onClick={() => handleSendViaBoth(sendingQuotation)}
                >
                  <div className="rounded-full bg-purple-100 dark:bg-purple-900/50 p-2">
                    <Send className="h-5 w-5 text-purple-600" />
                  </div>
                  <div className="text-left">
                    <div className="font-semibold text-foreground">{t('sendDialog.viaBoth')}</div>
                    <div className="text-xs text-muted-foreground">{t('sendDialog.viaBoth')}</div>
                  </div>
                </Button>
              </div>}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
