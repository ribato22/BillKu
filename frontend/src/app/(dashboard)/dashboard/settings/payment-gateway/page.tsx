"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { CreditCard, Eye, EyeOff, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { paymentGatewayService, type PaymentGatewayConfig } from "@/lib/services/payment-gateway";
import { toast } from "sonner";

const newGateway = { serverKey: "", signatureSecretKey: "", clientKey: "", isActive: true, isSandbox: true };
type GatewayDraft = typeof newGateway & { id?: string };

function editConfig(config: PaymentGatewayConfig): GatewayDraft {
  return {
    id: config.id,
    serverKey: "",
    signatureSecretKey: "",
    clientKey: config.clientKey ?? "",
    isActive: config.isActive,
    isSandbox: config.isSandbox,
  };
}

export default function PaymentGatewayPage() {
  const t = useTranslations("settings.paymentGateway");
  const [draft, setDraft] = useState<GatewayDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showKey, setShowKey] = useState(false);

  useEffect(() => {
    let current = true;
    paymentGatewayService.getConfigs().then((configs) => {
      if (current) {
        const config = configs.find((entry) => entry.provider === "MIDTRANS");
        setDraft(config ? editConfig(config) : null);
      }
    }).catch(() => {
      if (current) setLoadFailed(true);
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, []);

  async function saveGateway(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    try {
      const signatureSecretKey = draft.signatureSecretKey.trim();
      const fields = {
        isActive: draft.isActive,
        isSandbox: draft.isSandbox,
        clientKey: draft.clientKey.trim(),
        ...(signatureSecretKey && { signatureSecretKey }),
      };
      const serverKey = draft.serverKey.trim();
      const config = draft.id
        ? await paymentGatewayService.updateConfig(draft.id, { ...fields, ...(serverKey && { serverKey }) })
        : await paymentGatewayService.createConfig({ ...fields, provider: "MIDTRANS", serverKey });
      setDraft(editConfig(config));
      setShowKey(false);
      toast.success(t("saveSuccess"));
    } catch {
      toast.error(t("saveError"));
    } finally {
      setSaving(false);
    }
  }

  async function deleteGateway() {
    if (!draft?.id || !window.confirm(t("deleteConfirm"))) return;
    setSaving(true);
    try {
      await paymentGatewayService.deleteConfig(draft.id);
      setDraft(null);
      setShowKey(false);
      toast.success(t("deleteSuccess"));
    } catch {
      toast.error(t("deleteError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-muted-foreground">{t("subtitle")}</p>
      </div>
      {loading ? (
        <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
      ) : loadFailed ? (
        <p role="alert">{t("loadError")}</p>
      ) : draft ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><CreditCard className="h-5 w-5" />Midtrans</CardTitle>
            <CardDescription>{t("midtransGuide")}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={saveGateway}>
              <fieldset className="space-y-5" disabled={saving}>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="midtrans-server-key">{t("serverKey")}</Label>
                    <div className="flex items-center gap-2">
                      <Input id="midtrans-server-key" type={showKey ? "text" : "password"} autoComplete="new-password"
                        required={!draft.id} value={draft.serverKey}
                        placeholder={draft.id ? t("keepServerKey") : t("serverKeyPlaceholder")}
                        onChange={(event) => setDraft({ ...draft, serverKey: event.target.value })} />
                      <Button type="button" variant="ghost" size="icon" aria-label={t("showEnteredKey")}
                        aria-pressed={showKey} onClick={() => setShowKey(!showKey)}>
                        {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="midtrans-client-key">{t("clientKey")}</Label>
                    <Input id="midtrans-client-key" value={draft.clientKey} placeholder={t("clientKeyPlaceholder")}
                      onChange={(event) => setDraft({ ...draft, clientKey: event.target.value })} />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="midtrans-signature-key">{t("signatureSecretKey")}</Label>
                  <Input id="midtrans-signature-key" type="password" autoComplete="new-password"
                    aria-describedby="midtrans-signature-guide" value={draft.signatureSecretKey}
                    placeholder={draft.id ? t("keepSignatureKey") : t("signaturePlaceholder")}
                    onChange={(event) => setDraft({ ...draft, signatureSecretKey: event.target.value })} />
                  <p id="midtrans-signature-guide" className="text-sm text-muted-foreground">{t("signatureGuide")}</p>
                </div>
                <div className="flex items-center gap-3">
                  <Switch id="midtrans-sandbox" checked={draft.isSandbox} onCheckedChange={(isSandbox) => setDraft({ ...draft, isSandbox })} />
                  <Label htmlFor="midtrans-sandbox">{t("sandboxMode")}</Label>
                </div>
                <div className="flex items-center gap-3">
                  <Switch id="midtrans-active" checked={draft.isActive} onCheckedChange={(isActive) => setDraft({ ...draft, isActive })} />
                  <Label htmlFor="midtrans-active">{t("active")}</Label>
                </div>
                <div className="flex justify-end gap-2">
                  {draft.id && <Button type="button" variant="ghost" onClick={deleteGateway}>
                    <Trash2 className="mr-2 h-4 w-4" />{t("deleteGateway")}
                  </Button>}
                  <Button type="submit" disabled={!draft.id && !draft.serverKey.trim()}>
                    {saving ? t("saving") : t("saveConfig")}
                  </Button>
                </div>
              </fieldset>
            </form>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>{t("noGateways")}</CardTitle>
            <CardDescription>{t("addGatewayDesc")}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" onClick={() => setDraft(newGateway)}>
              <Plus className="mr-2 h-4 w-4" />Midtrans
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
