"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { Check, ChevronsUpDown, Plus, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { authService } from "@/lib/auth";
import { formatMoney, toMinorUnits } from "@/lib/money";
import type { InvoiceCurrency } from "./use-business-currency";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export interface CatalogCustomer { id: string; name: string; email?: string; phone?: string }
export interface CatalogProduct { id: string; name: string; price: number; unit?: string }
type Entry = CatalogCustomer | CatalogProduct;
type PickerProps = { id?: string; selectedId?: string; label?: string; disabled?: boolean } & (
  | { kind: "customer"; onChoose: (entry: CatalogCustomer) => void }
  | { kind: "product"; currency: InvoiceCurrency | null; usedIds: string[]; onChoose: (entry: CatalogProduct) => void }
);

export function InvoiceCatalogPicker(props: PickerProps) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const title = t(props.kind === "customer" ? "invoiceNew.customerPlaceholder" : "invoiceCatalog.chooseProduct");
  const [saving, setSaving] = useState(false);
  function select(entry: Entry) {
    if (props.kind === "customer") props.onChoose(entry);
    else if ("price" in entry) props.onChoose(entry);
    setOpen(false);
  }

  return <Dialog open={open} onOpenChange={next => { if (!saving) setOpen(next); }}>
    <DialogTrigger asChild>
      <Button type="button" id={props.id} variant="outline" disabled={props.disabled}
        className="h-auto min-h-10 w-full justify-between gap-2 whitespace-normal text-left font-normal">
        <span className="break-words">{props.label || title}</span><ChevronsUpDown aria-hidden className="shrink-0 text-muted-foreground" />
      </Button>
    </DialogTrigger>
    {open && <CatalogDialog picker={props} title={title} onSelect={select} saving={saving} setSaving={setSaving} />}
  </Dialog>;
}

function CatalogDialog({ picker, title, onSelect, saving, setSaving }: {
  picker: PickerProps; title: string; onSelect: (entry: Entry) => void;
  saving: boolean; setSaving: (value: boolean) => void;
}) {
  const t = useTranslations();
  const fieldId = useId();
  const customer = picker.kind === "customer";
  const endpoint = customer ? "/customers" : "/products";
  const addLabel = t(customer ? "customers.addCustomer" : "invoiceCatalog.addProduct");
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const params = new URLSearchParams({ search: query.trim(), page: String(page), pageSize: "20" });
  const path = endpoint + "?" + params.toString();
  const [result, setResult] = useState<{ path: string; entries: Entry[]; total: number; error?: boolean } | null>(null);
  const list = result?.path === path ? result : null;
  const [saveError, setSaveError] = useState("");
  useEffect(() => {
    if (creating) return;
    const controller = new AbortController();
    async function search() {
      try {
        const response = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const { data, meta } = await response.json();
        if (!controller.signal.aborted) setResult({ path, entries: data, total: meta.total });
      } catch {
        if (!controller.signal.aborted) setResult({ path, entries: [], total: 0, error: true });
      }
    }
    const timer = setTimeout(search, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, retry, creating]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const text = (key: string) => String(fields.get(key) ?? "").trim();
    const name = text("name");
    if (!name) { setSaveError(t(customer ? "customers.nameRequired" : "products.nameRequired")); return; }
    const body: Record<string, string | number | undefined> = { name };
    if (picker.kind === "product") {
      const price = picker.currency ? toMinorUnits(text("price"), picker.currency.minorUnit) : NaN;
      if (!Number.isSafeInteger(price)) { setSaveError(t("products.priceRequired")); return; }
      body.price = price;
      body.unit = text("unit") || undefined;
    } else {
      body.email = text("email") || undefined;
      body.phone = text("phone") || undefined;
    }
    setSaving(true);
    setSaveError("");
    try {
      const response = await authService.fetchWithAuth(endpoint, { method: "POST", body: JSON.stringify(body) });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      onSelect(data);
    } catch {
      setSaveError(t(customer ? "customers.saveError" : "products.saveError"));
    } finally {
      setSaving(false);
    }
  }

  const empty = t(query.trim() ? "common.noResults" : customer ? "customers.noCustomers" : "products.noProducts");
  const searchLabel = t(customer ? "customers.searchPlaceholder" : "invoiceCatalog.productSearch");
  return <DialogContent aria-describedby={undefined} showCloseButton={!saving} className="max-h-[90dvh] gap-5 overflow-y-auto p-5 sm:p-6">
    <DialogHeader className="text-left"><DialogTitle className="pr-6 text-xl tracking-tight">{creating ? addLabel : title}</DialogTitle></DialogHeader>
    {creating ? <form className="space-y-4" onSubmit={create}>
      <div className="space-y-2"><Label htmlFor={fieldId + "-name"}>{t("common.name")}</Label>
        <Input id={fieldId + "-name"} autoFocus required name="name" maxLength={100} defaultValue={query.trim()} disabled={saving} /></div>
      {picker.kind === "customer" ? <>
        <div className="space-y-2"><Label htmlFor={fieldId + "-email"}>{t("invoiceCatalog.contactEmail")}</Label>
          <Input id={fieldId + "-email"} name="email" type="email" disabled={saving} /></div>
        <div className="space-y-2"><Label htmlFor={fieldId + "-phone"}>{t("invoiceCatalog.contactPhone")}</Label>
          <Input id={fieldId + "-phone"} name="phone" type="tel" maxLength={20} disabled={saving} /></div>
      </> : <>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor={fieldId + "-price"}>{t("common.price")} ({picker.currency?.code})</Label>
            <Input id={fieldId + "-price"} name="price" type="number" required min={0}
              step={10 ** -(picker.currency?.minorUnit ?? 0)} disabled={saving} /></div>
          <div className="space-y-2"><Label htmlFor={fieldId + "-unit"}>{t("invoiceCatalog.unit")}</Label>
            <Input id={fieldId + "-unit"} name="unit" maxLength={20} disabled={saving} /></div>
        </div>
      </>}
      {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
      <DialogFooter className="mt-5 border-t pt-4">
        <Button type="button" disabled={saving} variant="outline" onClick={() => { setCreating(false); setSaveError(""); }}>{t("common.back")}</Button>
        <Button type="submit" disabled={saving}>{t(saving ? "invoiceNew.saving" : "invoiceCatalog.useNew")}</Button>
      </DialogFooter>
    </form> : <>
      <div className="space-y-2">
        <Label htmlFor={fieldId + "-search"}>{searchLabel}</Label>
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="pl-9" id={fieldId + "-search"} type="search" value={query} onChange={e => { setQuery(e.target.value); setPage(1); }} />
        </div>
      </div>
      {!list ? <p role="status" className="text-sm text-muted-foreground">{t("common.loading")}</p>
        : list.error ? <div className="space-y-2"><p role="alert" className="text-sm text-destructive">{t(customer ? "customers.loadError" : "invoiceNew.failedLoadData")}</p>
          <Button type="button" variant="outline" onClick={() => { setResult(null); setRetry(retry + 1); }}>{t("common.tryAgain")}</Button></div>
        : list.entries.length === 0 ? <p role="status" className="rounded-md bg-muted/60 px-4 py-5 text-center text-sm text-muted-foreground">{empty}</p>
        : <div className="max-h-[38dvh] divide-y overflow-y-auto rounded-md border">
          {list.entries.map(entry => {
            const disabled = picker.kind === "product" && picker.usedIds.includes(entry.id);
            const detail = "price" in entry && picker.kind === "product" && picker.currency
              ? [formatMoney(entry.price, picker.currency.code, picker.currency.minorUnit), entry.unit].filter(Boolean).join(" · ")
              : "email" in entry || "phone" in entry ? [entry.email, entry.phone].filter(Boolean).join(" · ") : "";
            return <Button type="button" variant="ghost" key={entry.id} disabled={disabled} onClick={() => onSelect(entry)}
              className="h-auto min-h-11 w-full justify-between whitespace-normal rounded-none px-3 py-2 text-left hover:bg-muted hover:text-foreground">
              <span className="min-w-0 break-words">{entry.name}{detail && <span className="block text-xs font-normal text-muted-foreground">{detail}</span>}</span>
              {picker.selectedId === entry.id && <Check aria-hidden className="shrink-0" />}
            </Button>;
          })}
        </div>}
      {list && list.total > 20 && <div className="flex items-center justify-between gap-1">
        <Button type="button" variant="outline" size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>{t("common.previous")}</Button>
        <span className="text-sm">{page} / {Math.ceil(list.total / 20)}</span>
        <Button type="button" variant="outline" size="sm" disabled={20 * page >= list.total} onClick={() => setPage(page + 1)}>{t("common.next")}</Button>
      </div>}
      <DialogFooter>
        <Button type="button" onClick={() => setCreating(true)} variant="outline"><Plus aria-hidden />{addLabel}</Button>
      </DialogFooter>
    </>}
  </DialogContent>;
}
