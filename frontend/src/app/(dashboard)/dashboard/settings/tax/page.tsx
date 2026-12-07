"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Download, FileSpreadsheet, Loader2, Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/components/auth-provider";
import { rememberInvoiceDefaults } from "@/components/use-invoice-defaults";
import { authService } from "@/lib/auth";
import { businessTaxFrom, percentFromBps, percentToBps, type BusinessTax } from "@/lib/invoice-tax";

type Settings = BusinessTax & { country: string | null };

export default function TaxSettingsPage() {
  const { business, role } = useAuth();
  return business && role === "owner" ? <TaxSettings key={business.id} businessId={business.id} /> : null;
}

function TaxSettings({ businessId }: { businessId: string }) {
  const t = useTranslations("settings.tax");
  const common = useTranslations("common");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [rate, setRate] = useState("");
  const [taxId, setTaxId] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<"saveSuccess" | "saveError" | "saveUnknown" | null>(null);
  const locked = saving || notice === "saveUnknown";
  const savingRef = useRef(false);
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportState, setExportState] = useState<"error" | "ready" | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await authService.fetchWithAuth("/business", { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const { data } = await res.json();
        const profile = businessTaxFrom(data, businessId);
        if (controller.signal.aborted) return;
        setSettings({ ...profile, country: data.country });
        setEnabled(profile.defaultTaxEnabled);
        setRate(percentFromBps(profile.defaultTaxRateBps));
        setTaxId(profile.taxId ?? "");
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [businessId, revision]);

  const bps = percentToBps(rate);
  const isIndonesian = /^(id|idn|indonesia)$/i.test(settings?.country?.trim() ?? "");
  const taxIdChanged = taxId !== (settings?.taxId ?? "");
  const normalizedId = isIndonesian ? taxId.trim().replace(/[. -]/g, "") : taxId.trim();
  const invalidId = taxIdChanged && isIndonesian && taxId.trim() !== "" && !/^\d{15,16}$/.test(normalizedId);
  const changed = settings && (enabled !== settings.defaultTaxEnabled || bps !== settings.defaultTaxRateBps || taxIdChanged);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!settings || !changed || bps === null || invalidId || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    const update: Partial<BusinessTax> = {};
    if (enabled !== settings.defaultTaxEnabled) update.defaultTaxEnabled = enabled;
    if (bps !== settings.defaultTaxRateBps) update.defaultTaxRateBps = bps;
    if (taxIdChanged) update.taxId = normalizedId || null;
    try {
      const res = await authService.fetchWithAuth("/business", { method: "PATCH", body: JSON.stringify(update) });
      if (!res.ok) {
        setNotice(res.status >= 500 || res.status === 408 ? "saveUnknown" : "saveError");
        return;
      }
      const { data } = await res.json();
      const profile = businessTaxFrom(data, businessId);
      if (data.defaultCurrency?.code && Number.isInteger(data.defaultCurrency.minorUnit)) {
        rememberInvoiceDefaults(data, businessId);
      }
      setSettings({ ...profile, country: data.country });
      setEnabled(profile.defaultTaxEnabled);
      setRate(percentFromBps(profile.defaultTaxRateBps));
      setTaxId(profile.taxId ?? "");
      setNotice("saveSuccess");
    } catch {
      setNotice("saveUnknown");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function exportCsv() {
    setExporting(true);
    setExportState(null);
    try {
      const params = new URLSearchParams();
      if (exportFrom) params.set("from", exportFrom);
      if (exportTo) params.set("to", exportTo);
      const res = await authService.fetchWithAuth("/invoices/export/efaktur?" + params);
      if (!res.ok) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "efaktur-export-" + new Date().toISOString().slice(0, 10) + ".csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportState("ready");
    } catch { setExportState("error"); }
    finally { setExporting(false); }
  }

  return <div className="mx-auto w-full max-w-3xl space-y-6">
    <header className="space-y-1">
      <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
      <p className="text-muted-foreground">{t("subtitle")}</p>
    </header>
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Receipt aria-hidden="true" size={20} />{t("defaultTitle")}</CardTitle>
        <CardDescription>{t("vatEnabledDesc")}</CardDescription>
      </CardHeader>
      <CardContent>
        {!settings ? loadError ? <div className="space-y-2">
          <p role="alert">{t("loadError")}</p>
          <Button variant="outline" onClick={() => { setLoadError(false); setRevision(n => n + 1); }}>{common("tryAgain")}</Button>
        </div> : <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> :
          <form onSubmit={save} className="space-y-5" onChange={() => setNotice(null)}>
            <div className="flex min-h-11 items-center justify-between gap-4">
              <Label htmlFor="default-tax-enabled">{t("vatEnabled")}</Label>
              <Switch id="default-tax-enabled" checked={enabled} disabled={locked}
                onCheckedChange={value => { setEnabled(value); setNotice(null); }} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="default-tax-rate">{t("vatRate")}</Label>
              <Input id="default-tax-rate" className="w-36" inputMode="decimal" type="text" autoComplete="off"
                value={rate} disabled={locked} aria-invalid={bps === null} aria-describedby="default-tax-rate-help"
                onChange={event => setRate(event.target.value)} />
              <p id="default-tax-rate-help" className={bps === null ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                {t(bps === null ? "invalidRate" : "rateHint")}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="business-tax-id">{t(isIndonesian ? "taxId" : "foreignTaxId")}</Label>
              <Input id="business-tax-id" value={taxId} onChange={event => setTaxId(event.target.value)}
                disabled={locked} maxLength={50} autoComplete="off" aria-invalid={invalidId} aria-describedby="tax-id-help" />
              <p id="tax-id-help" className={invalidId ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                {t(isIndonesian ? "idHint" : "foreignIdHint")}
              </p>
            </div>
            {notice && <p role={notice === "saveSuccess" ? "status" : "alert"} className="text-sm">{t(notice)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={saving || !changed || bps === null || invalidId} className="min-h-11 w-full sm:w-auto">
                {saving && <Loader2 className="animate-spin" aria-hidden="true" />}{t(saving ? "saving" : "save")}
              </Button>
              {notice === "saveUnknown" && <Button type="button" variant="outline" className="min-h-11 w-full sm:w-auto"
                onClick={() => { setNotice(null); setSettings(null); setLoadError(false); setRevision(n => n + 1); }}>
                {t("reloadSaved")}
              </Button>}
            </div>
          </form>}
      </CardContent>
    </Card>
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><FileSpreadsheet aria-hidden="true" size={20} />{t("eFaktur")}</CardTitle>
        <CardDescription>{t("eFakturDesc")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5"><Label htmlFor="export-from">{t("from")}</Label>
            <Input id="export-from" type="date" value={exportFrom} max={exportTo || undefined} onChange={event => setExportFrom(event.target.value)} /></div>
          <div className="min-w-0 space-y-1.5"><Label htmlFor="export-to">{t("to")}</Label>
            <Input id="export-to" type="date" value={exportTo} min={exportFrom || undefined} onChange={event => setExportTo(event.target.value)} /></div>
        </div>
        {exportState && <p role={exportState === "ready" ? "status" : "alert"} className="text-sm">
          {t(exportState === "ready" ? "exportReady" : "exportError")}
        </p>}
        <Button variant="outline" onClick={exportCsv} disabled={exporting || !!(exportFrom && exportTo && exportFrom > exportTo)}
          className="min-h-11 w-full sm:w-auto"><Download aria-hidden="true" />{t(exporting ? "exporting" : "download")}</Button>
      </CardContent>
    </Card>
  </div>;
}
