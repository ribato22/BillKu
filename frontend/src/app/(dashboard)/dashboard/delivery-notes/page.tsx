"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Plus, Trash2, Loader2, Truck,
} from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { getInvoiceList } from "@/lib/invoice-list";
import { jakartaDay } from "@/lib/jakarta-date";
import { ConfirmDelivery, getDeliveryLines, type DeliveryNote } from "./confirm-delivery";

interface DeliveryNoteItem {
  description: string;
  qty: number;
  unit: string;
  productId?: string;
  invoiceItemId?: string;
}

interface Invoice {
  id: string;
  invoiceNumber: string;
}

interface Product {
  id: string;
  name: string;
  unit: string;
}

export default function DeliveryNotesPage() {
  return <Suspense><DeliveryNotes /></Suspense>;
}

function DeliveryNotes() {
  const scopedInvoice = useSearchParams().get("invoiceId") || "";
  const t = useTranslations("deliveryNotes");
  const tc = useTranslations("common");
  const [notes, setNotes] = useState<DeliveryNote[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [review, setReview] = useState<DeliveryNote | null>(null);
  const [saving, setSaving] = useState(false);
  const pendingInvoice = useRef<AbortController | null>(null);
  const [fetchingInvoice, setFetchingInvoice] = useState(false);
  const [autoFilled, setAutoFilled] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [formData, setFormData] = useState({
    invoiceId: "",
    deliveryDate: jakartaDay.format(new Date()),
    recipient: "",
    address: "",
    notes: "",
    items: [{ description: "", qty: 1, unit: "pcs" }] as DeliveryNoteItem[],
  });

  useEffect(() => {
    const controller = new AbortController();
    setReview(null);
    void loadData(controller.signal);
    return () => controller.abort();
  }, [scopedInvoice]);

  async function loadData(signal?: AbortSignal) {
    try {
      setLoading(true);
      const nRes = await authService.fetchWithAuth("/delivery-notes" + (scopedInvoice ? "?invoiceId=" + encodeURIComponent(scopedInvoice) : ""), { cache: "no-store", signal });
      if (!nRes.ok) throw Error();
      const nData = await nRes.json();
      if (!signal?.aborted) setNotes(nData.data || []);
    } catch (error) {
      if (signal?.aborted) return;
      console.error(error); setNotes([]);
      toast.error(t("loadError"));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  async function handleInvoiceSelect(invoiceId: string) {
    pendingInvoice.current?.abort();
    const controller = new AbortController();
    pendingInvoice.current = controller;
    setFormData((prev) => ({ ...prev, invoiceId, items: [], recipient: "", address: "" }));
    setAutoFilled(false);

    if (!invoiceId) return;

    try {
      setFetchingInvoice(true);
      const inv = await getDeliveryLines(invoiceId, controller.signal);
      if (controller.signal.aborted) return;
      const invoiceItems: DeliveryNoteItem[] = inv.items.filter(item => Number(item.remaining) > 0).map(item => ({
        description: item.description,
        qty: Number(item.remaining),
        unit: item.product?.unit || "pcs",
        productId: item.product?.id,
        invoiceItemId: item.id,
      }));

      // Auto-fill recipient and address from customer
      const recipient = inv.customer?.name || "";
      const address = inv.customer?.address || "";

      setFormData((prev) => ({
        ...prev,
        invoiceId,
        recipient: prev.recipient || recipient,
        address: prev.address || address,
        items: invoiceItems,
      }));
      if (invoiceItems.length > 0) {
        setAutoFilled(true);
        toast.success(t("autoFillSuccess", { count: invoiceItems.length }));
      }
    } catch {
      if (!controller.signal.aborted) toast.error(t("loadError"));
    } finally {
      if (!controller.signal.aborted) setFetchingInvoice(false);
    }
  }

  function openCreateDialog() {
    pendingInvoice.current?.abort();
    setFetchingInvoice(false);
    setFormData({
      invoiceId: "",
      deliveryDate: jakartaDay.format(new Date()),
      recipient: "",
      address: "",
      notes: "",
      items: [{ description: "", qty: 1, unit: "pcs" }],
    });
    setAutoFilled(false);
    setIsDialogOpen(true);
    if (scopedInvoice) void handleInvoiceSelect(scopedInvoice);
    Promise.all([getInvoiceList(), authService.fetchWithAuth("/products")]).then(async ([rows, response]) => {
      if (!response.ok) throw Error();
      setInvoices(rows);
      setProducts((await response.json()).data ?? []);
    }).catch(() => toast.error(t("loadError")));
  }

  function addItem() {
    setFormData({
      ...formData,
      items: [...formData.items, { description: "", qty: 1, unit: "pcs" }],
    });
  }

  function removeItem(idx: number) {
    setFormData({
      ...formData,
      items: formData.items.filter((_, i) => i !== idx),
    });
  }

  function updateItem(idx: number, field: keyof DeliveryNoteItem, value: string | number) {
    const items = [...formData.items];
    items[idx] = { ...items[idx], [field]: value, ...(field !== "qty" && { invoiceItemId: undefined }) };
    setFormData({ ...formData, items });
  }

  function selectProduct(idx: number, productId: string) {
    const product = products.find((p) => p.id === productId);
    if (!product) return;
    const items = [...formData.items];
    items[idx] = {
      ...items[idx],
      productId: product.id,
      invoiceItemId: undefined,
      description: product.name,
      unit: product.unit || "pcs",
    };
    setFormData({ ...formData, items });
  }

  async function handleSubmit() {
    if (saving || fetchingInvoice) return;
    if (!formData.invoiceId) {
      toast.error(t("invoiceRequired"));
      return;
    }
    if (!formData.recipient.trim()) {
      toast.error(t("recipientRequired"));
      return;
    }

    try {
      setSaving(true);
      const res = await authService.fetchWithAuth("/delivery-notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      if (!res.ok) throw new Error("Failed");
      toast.success(t("createSuccess"));
      setIsDialogOpen(false);
      await loadData();
    } catch {
      toast.error(t("createError"));
    } finally { setSaving(false); }
  }

  async function handleDelete(n: DeliveryNote) {
    if (!confirm(t("deleteConfirm", { number: n.noteNumber }))) return;
    try {
      const res = await authService.fetchWithAuth(`/delivery-notes/${n.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to delete");
      toast.success(t("deleteSuccess"));
      loadData();
    } catch {
      toast.error(t("deleteError"));
    }
  }

  return (
    <div className="space-y-6">
      {scopedInvoice && <p className="text-sm">{t("forSelectedInvoice")} · <Link href="/dashboard/delivery-notes" className="underline">{t("allDeliveries")}</Link></p>}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          <p className="text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={openCreateDialog}>
              <Plus className="mr-2 h-4 w-4" /> {t("createDeliveryNote")}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t("newDeliveryNote")}</DialogTitle>
              <DialogDescription>{t("newDeliveryNoteDesc")}</DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="space-y-2">
                <Label>{t("invoiceLabel")}</Label>
                <Select value={formData.invoiceId} onValueChange={handleInvoiceSelect}>
                    <SelectTrigger aria-label={t("invoiceLabel")}>
                    {fetchingInvoice ? (
                      <span className="flex items-center gap-2 text-muted-foreground">
                        <Loader2 className="h-3 w-3 animate-spin" /> {t("loadingItems")}
                      </span>
                    ) : (
                      <SelectValue placeholder={t("invoicePlaceholder")} />
                    )}
                  </SelectTrigger>
                  <SelectContent>
                    {invoices.map((inv) => (
                      <SelectItem key={inv.id} value={inv.id}>{inv.invoiceNumber}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>{t("deliveryDateLabel")}</Label>
                  <Input type="date" value={formData.deliveryDate}
                    onChange={(e) => setFormData({ ...formData, deliveryDate: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label>{t("recipientLabel")}</Label>
                  <Input placeholder={t("recipientPlaceholder")} value={formData.recipient}
                    onChange={(e) => setFormData({ ...formData, recipient: e.target.value })} />
                </div>
              </div>
              <div className="space-y-2">
                <Label>{t("addressLabel")}</Label>
                <Input placeholder={t("addressPlaceholder")} value={formData.address}
                  onChange={(e) => setFormData({ ...formData, address: e.target.value })} />
              </div>
              <div className="space-y-2">
                <Label>{t("notesLabel")}</Label>
                <Input placeholder={t("notesPlaceholder")} value={formData.notes}
                  onChange={(e) => setFormData({ ...formData, notes: e.target.value })} />
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Label className="text-base font-semibold">{t("deliveryItems")}</Label>
                    {autoFilled && (
                      <span className="inline-flex items-center rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700">
                        {t("autoFillFromInvoice")}
                      </span>
                    )}
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={addItem}>
                    <Plus className="mr-1 h-3 w-3" /> {t("addItem")}
                  </Button>
                </div>
                {formData.items.map((item, idx) => (
                  <div key={idx} className="space-y-2 rounded-lg border p-3">
                    <div className="space-y-1">
                      <Label className="text-xs text-muted-foreground">{t("selectFromProducts")}</Label>
                      <Select value={item.productId || ""} onValueChange={(v) => selectProduct(idx, v)}>
                        <SelectTrigger><SelectValue placeholder={t("selectProductPlaceholder")} /></SelectTrigger>
                        <SelectContent>
                          {products.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name} ({p.unit || "pcs"})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="grid grid-cols-12 gap-2 items-end">
                      <div className="col-span-5">
                        <Input placeholder={t("descriptionPlaceholder")} value={item.description}
                          onChange={(e) => updateItem(idx, "description", e.target.value)} />
                      </div>
                      <div className="col-span-3">
                        <Input type="number" placeholder={t("qtyPlaceholder")} value={item.qty}
                          onChange={(e) => updateItem(idx, "qty", Number(e.target.value))} />
                      </div>
                      <div className="col-span-3">
                        <Input placeholder={t("unitPlaceholder")} value={item.unit}
                          onChange={(e) => updateItem(idx, "unit", e.target.value)} />
                      </div>
                      <div className="col-span-1">
                        <Button type="button" variant="ghost" size="icon" onClick={() => removeItem(idx)}
                          disabled={formData.items.length === 1}>
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsDialogOpen(false)}>{tc("cancel")}</Button>
              <Button disabled={saving || fetchingInvoice || !formData.items.length} onClick={handleSubmit}>{t("createDeliveryNote")}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t("totalDeliveryNotes")}</CardTitle>
            <Truck className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent><div className="text-2xl font-bold">{notes.length}</div></CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : notes.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Truck className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">{t("noDeliveryNotes")}</h3>
              <p className="text-muted-foreground">{t("createFirst")}</p>
              <Button className="mt-4" onClick={openCreateDialog}>
                <Plus className="mr-2 h-4 w-4" /> {t("createDeliveryNote")}
              </Button>
            </div>
          ) : (
            <ul className="divide-y">{notes.map(note => <li key={note.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0 space-y-1">
                <p className="break-words font-medium">{note.noteNumber} · {note.recipient}</p>
                <p className="break-words text-sm text-muted-foreground">{note.invoice.invoiceNumber} · {new Date(note.deliveryDate).toLocaleDateString(undefined, { timeZone: "UTC" })} · {t("itemCount", { count: note.items.length })}</p>
                <p className="text-sm">{note.confirmedAt ? t("confirmed") : t("pending")}</p>
              </div>
              <div className="flex flex-wrap gap-1">
                <Button className="min-h-11" variant={note.confirmedAt ? "outline" : "default"} onClick={() => setReview(note)}>
                  {note.confirmedAt ? t("viewDelivery") : t("confirmDelivery")}
                </Button>
                {!note.confirmedAt && <Button variant="ghost" size="icon" className="min-h-11 min-w-11 text-destructive"
                  aria-label={tc("delete") + " " + note.noteNumber} onClick={() => handleDelete(note)}><Trash2 className="size-4" /></Button>}
              </div>
            </li>)}</ul>
          )}
        </CardContent>
      </Card>
      {review && <ConfirmDelivery key={review.id} note={review} close={() => setReview(null)} updateNote={updated => {
        setReview(updated); setNotes(prev => prev.map(row => row.id === updated.id ? updated : row));
      }} completed={() => {
        setReview(null); toast.success(t("confirmed")); void loadData();
      }} />}
    </div>
  );
}
