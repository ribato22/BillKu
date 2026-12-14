"use client";

import { useEffect, useState, useRef, use } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  ArrowLeft,
  Printer,
  Download,
  Edit,
  FileCheck2,
  CheckCircle,
  Loader2,
  CreditCard,
  Plus,
  MessageCircle,
} from "lucide-react";
import { toast } from "sonner";
import { ReminderHistory } from "@/components/reminder-preview";
import { whatsappService } from "@/lib/services/whatsapp";
import { authService } from "@/lib/auth";
import { onCustomerLinksChange } from "@/lib/customer-link-events";
import { useAuth } from "@/components/auth-provider";
import { paymentGatewayService } from "@/lib/services/payment-gateway";

import { formatMoney, minorUnits } from "@/lib/money";
import { InvoiceCreditNotes } from "@/components/invoice-credit-notes";
import { InvoiceDeliveryProgress } from "../../delivery-notes/invoice-delivery-progress";
import { InvoiceMarginCard } from "@/components/invoice-margin";
import { InvoiceReturns } from "@/components/invoice-returns";
import { InvoiceEmailActions } from "@/components/invoice-email-actions";
import { CustomerDocumentLinks } from "@/components/customer-document-links";

function InvoiceCheckout({ invoiceId }: { invoiceId: string }) {
  const t = useTranslations("invoiceDetail");
  const [linkId, setLinkId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function createLink() {
    setBusy(true);
    setFailed(false);
    try {
      const link = await paymentGatewayService.createPaymentLink(invoiceId, { provider: "MIDTRANS" });
      setLinkId(link.id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (linkId) {
    return <Button variant="outline" asChild>
      <Link href={`/pay/${encodeURIComponent(linkId)}`} target="_blank" rel="noopener noreferrer">
        {t("openCustomerLink")}
      </Link>
    </Button>;
  }
  return <div>
    <Button variant="outline" onClick={createLink} disabled={busy}>
      {busy && <Loader2 className="h-4 w-4 animate-spin" />}
      {t("createPaymentLink")}
    </Button>
    {failed && <p role="alert" className="mt-1 text-sm">
      {t("checkoutUnavailable")}{" "}
      <Link className="underline" href="/dashboard/settings/payment-gateway">{t("gatewaySettings")}</Link>
    </p>}
  </div>;
}


function formatDate(date: Date | string | undefined | null): string {
  if (!date) return "—";
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

/**
 * Interpolate template HTML with invoice data.
 * Supports {{variable}} replacement and {{#items}}...{{/items}} loop.
 */
function interpolateTemplate(
  html: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoice: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  customer: any,
): string {
  const business = invoice.business || {};
  const items = invoice.items || [];
  const currency = invoice.currency || { symbol: "Rp", symbolPosition: "before" };

  const digits = invoice.currencyMinorUnit ?? invoice.currency?.minorUnit ?? minorUnits(invoice.currencyCode);
  const formatPlain = (value: number) => (value / 10 ** digits).toLocaleString("id-ID", { minimumFractionDigits: digits, maximumFractionDigits: digits });

  const escape = (value: string) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  // Build variable map
  const vars: Record<string, string> = {
    "{{businessName}}": business.name || "—",
    "{{businessAddress}}": business.address || "",
    "{{businessPhone}}": business.phone || "",
    "{{businessEmail}}": business.email || "",
    "{{logoUrl}}": business.logoUrl || "",
    "{{invoiceNumber}}": invoice.invoiceNumber || "",
    "{{issueDate}}": formatDate(invoice.issueDate),
    "{{dueDate}}": formatDate(invoice.dueDate),
    "{{customerName}}": customer?.name || "—",
    "{{customerAddress}}": customer?.address || "",
    "{{customerEmail}}": customer?.email || "",
    "{{customerPhone}}": customer?.phone || "",
    "{{currencySymbol}}": currency.symbol || "Rp",
    "{{totalPaid}}": formatPlain(Number(invoice.totalPaid)),
    "{{totalCredited}}": formatPlain(Number(invoice.totalCredited)),
    "{{remaining}}": formatPlain(Number(invoice.remaining)),
    "{{grandTotal}}": formatPlain(Number(invoice.total || 0)),
    "{{subtotal}}": formatPlain(Number(invoice.subtotal || 0)),
    "{{taxAmount}}": formatPlain(Number(invoice.taxAmount || 0)),
    "{{discount}}": formatPlain(Number(invoice.discountAmount || 0)),
    "{{bankName}}": business.bankName || "",
    "{{bankAccountNumber}}": business.bankAccountNumber || "",
    "{{bankAccountName}}": business.bankAccountName || "",
    "{{notes}}": invoice.notes || "",
    "{{status}}": invoice.status || "",
  };

  let result = html;

  // Handle {{#items}}...{{/items}} loop
  const itemsMatch = result.match(/\{\{#items\}\}([\s\S]*?)\{\{\/items\}\}/);
  if (itemsMatch) {
    const itemTemplate = itemsMatch[1];
    const renderedItems = items
      .map((item: { description?: string; product?: { name: string }; qty: number; unitPrice: number; total: number }) => {
        let itemHtml = itemTemplate;
        itemHtml = itemHtml.replace(/\{\{description\}\}/g, () => escape(item.description || item.product?.name || "—"));
        itemHtml = itemHtml.replace(/\{\{qty\}\}/g, String(item.qty || 0));
        itemHtml = itemHtml.replace(/\{\{unitPrice\}\}/g, formatPlain(Number(item.unitPrice || 0)));
        itemHtml = itemHtml.replace(/\{\{total\}\}/g, formatPlain(Number(item.total || 0)));
        return itemHtml;
      })
      .join("");
    result = result.replace(/\{\{#items\}\}[\s\S]*?\{\{\/items\}\}/, renderedItems);
  }

  // Replace all simple variables
  for (const [key, value] of Object.entries(vars)) {
    result = result.replace(new RegExp(key.replace(/[{}]/g, "\\$&"), "g"), () => escape(value));
  }

  // Handle logo: if {{logoUrl}} was in the template but business has no logo, remove any img tag
  // that has an empty src
  result = result.replace(/<img[^>]*src=""[^>]*>/g, "");

  return result;
}

export default function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const owner = useAuth().role === "owner";
  return <InvoiceDetail key={id + ":" + owner} id={id} owner={owner} />;
}

function InvoiceDetail({ id, owner }: { id: string; owner: boolean }) {
  const [downloading, setDownloading] = useState(false);
  const t = useTranslations("invoiceDetail");
  const tLedger = useTranslations("billingLedger");
  const tReceipt = useTranslations("paymentReceipt");
  const tInvoice = useTranslations("invoices");
  const gateway = useTranslations("pendingGateway");
  const balance = useTranslations("customerBalances");
  const printRef = useRef<HTMLDivElement>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [invoice, setInvoice] = useState<any>(null);
  const [templateHtml, setTemplateHtml] = useState<string | null>(null);
  const td = useTranslations("deliveryPilot");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const [sendingReminder, setSendingReminder] = useState(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const [justIssued, setJustIssued] = useState(false);

  useEffect(() => {
    void loadData();
    const unsubscribe = onCustomerLinksChange(() => void loadData());
    return () => { unsubscribe(); detailRequest.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    async function loadTemplate() {
      try {
        const res = await authService.fetchWithAuth("/invoice-templates/default", { signal: controller.signal });
        if (res.ok) {
          const template = await res.json();
          if (!controller.signal.aborted) setTemplateHtml(template.data?.htmlBody || null);
        }
      } catch {
        // The standard invoice layout is available without a custom template.
      }
    }
    void loadTemplate();
    return () => controller.abort();
  }, [owner]);

  async function loadData() {
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    try {
      const invoiceRes = await authService.fetchWithAuth(`/invoices/${id}`, { signal: controller.signal, cache: "no-store" });
      if (!invoiceRes.ok) {
        if ([403, 404, 410].includes(invoiceRes.status)) {
          setNotFound(true);
          setInvoice(null);
          return;
        }
        throw new Error("Invoice unavailable");
      }
      const invoiceData = await invoiceRes.json();
      const detail = invoiceData.data || invoiceData;
      if (detail.id !== id) throw new Error("Unexpected invoice");
      setInvoice(detail);
      setDetailRevision(current => current + 1);
      setNotFound(false);
    } catch {
      if (invoice && !controller.signal.aborted) toast.error(t("failedLoadInvoice"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function refreshAfterReturn() {
    // A failed read must not leave a payment action for the old balance.
    setInvoice(null);
    setLoading(true);
    void loadData();
  }

  function getStatusBadge(status: string) {
    const styles: Record<string, { variant: "default" | "secondary" | "destructive" | "outline"; label: string }> = {
      draft: { variant: "secondary", label: tLedger("draft") },
      sent: { variant: "default", label: tLedger("issued") },
      partial: { variant: "outline", label: tInvoice("statusPartial") },
      paid: { variant: "outline", label: t("statusPaid") },
      overdue: { variant: "destructive", label: t("statusOverdue") },
      cancelled: { variant: "secondary", label: t("statusCancelled") },
    };
    const style = styles[status] || styles.draft;
    return <Badge variant={style.variant}>{style.label}</Badge>;
  }

  async function changeStatus(status: "paid" | "sent") {
    if (!owner || !invoice || changingStatus || (status === "paid" && Number(invoice.total) !== 0)) return;

    try {
      setChangingStatus(true);
      const res = await authService.fetchWithAuth(`/invoices/${id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const updated = body?.data;
        if (updated?.id === id && updated.status === status) {
          setInvoice({ ...invoice, status: updated.status, publicId: updated.publicId === undefined ? invoice.publicId : updated.publicId });
        }
        if (status === "sent") setJustIssued(true);
        toast.success(status === "paid" ? t("markedPaid") : tLedger("issuedInvoice"));
      } else {
        toast.error(t("failedChangeStatus"));
      }
    } catch {
      toast.error(t("failedChangeStatus"));
    } finally {
      await loadData();
      setChangingStatus(false);
    }
  }

  async function downloadPdf() {
    setDownloading(true);
    try {
      const response = await authService.fetchWithAuth("/invoices/" + encodeURIComponent(id) + "/pdf");
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "invoice-" + invoice.invoiceNumber + ".pdf";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch { toast.error(t("pdfError")); }
    finally { setDownloading(false); }
  }

  function handlePrint() {
    window.print();
  }

  async function handleSendReminder() {
    if (!invoice?.customer?.phone) {
      toast.error(t("noPhoneError"));
      return;
    }

    try {
      setSendingReminder(true);
      const result = await whatsappService.sendInvoiceReminder(id, undefined, Number(invoice.remaining));
      if (result.success) toast.success(td("SENT"));
      else toast.error(result.error || t("failedSendReminder"));
      setHistoryOpen(true);
      setHistoryRevision(n => n + 1);
    } catch (error) {
      console.error("Failed to send reminder:", error);
      toast.error(t("failedSendReminderWA"));
    } finally {
      setSendingReminder(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!invoice) {
    return <div className="space-y-4 py-8">
      <p role="alert">{t(notFound ? "invoiceNotFound" : "failedLoadInvoice")}</p>
      <div className="flex flex-wrap gap-2">
        {!notFound && <Button onClick={() => { setLoading(true); void loadData(); }}>{t("retry")}</Button>}
        <Button variant="outline" asChild><Link href="/dashboard/invoices">{t("backToInvoices")}</Link></Button>
      </div>
    </div>;
  }

  const customer = invoice.customer;
  const items = invoice.items || [];
  const payments = invoice.payments || [];
  const totalPaid = Number(invoice.totalPaid);
  const totalCredited = Number(invoice.totalCredited);
  const remainingBalance = Number(invoice.remaining);
  const overpaid = Number(invoice.overpaid);
  const digits = invoice.currencyMinorUnit ?? invoice.currency?.minorUnit ?? minorUnits(invoice.currencyCode);
  const money = (value: number) => formatMoney(Number(value), invoice.currencyCode, digits);
  const pending = invoice.pendingPosting === true;
  const isOpen = !pending && ["draft", "sent", "partial"].includes(invoice.status);
  const canRecordPayment = owner && isOpen && remainingBalance > 0;

  // Render template-based HTML or fallback
  // Custom templates may instruct the customer to pay the unposted balance.
  const renderedInvoiceHtml = !pending && templateHtml
    ? interpolateTemplate(templateHtml, invoice, customer)
    : null;

  return (
    <div className="min-w-0 space-y-6">
      {/* Header - Hidden on print */}
      <header className="space-y-4 print:hidden">
        <div className="flex flex-col gap-4 md:flex-row md:flex-wrap md:items-center md:justify-between">
          <div className="flex min-w-0 items-start gap-2">
            <Button variant="ghost" size="icon" className="size-11" asChild>
              <Link href="/dashboard/invoices" aria-label={t("backToInvoices")}>
                <ArrowLeft aria-hidden="true" />
              </Link>
            </Button>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h1 className="min-w-0 wrap-anywhere text-2xl font-bold tracking-tight">{invoice.invoiceNumber}</h1>
                {getStatusBadge(invoice.status)}
              </div>
              <p className="mt-1 wrap-anywhere text-sm text-muted-foreground">{customer?.name || t("detailTitle")}</p>
            </div>
          </div>
          {owner && !pending && invoice.status === "draft" && Number(invoice.total) > 0 && (
            <Button size="lg" className="min-h-11 w-full sm:w-auto sm:self-start" disabled={changingStatus} onClick={() => changeStatus("sent")}>
              {changingStatus ? <Loader2 className="animate-spin" /> : <FileCheck2 />}
              {tLedger("issue")}
            </Button>
          )}
          {owner && !pending && invoice.publicId && ["sent", "partial", "paid"].includes(invoice.status) &&
            <CustomerDocumentLinks key={invoice.publicId} publicId={invoice.publicId} kind="invoice" focusPrimary={justIssued} />}
        </div>

        {pending && <div role="status" className="space-y-2 rounded-lg border bg-muted p-3 text-sm">
          <p className="font-medium">{gateway("owner")}</p>
          {owner && <Button asChild variant="outline" className="min-h-11"><Link href="/dashboard/payments">{gateway("review")}</Link></Button>}
        </div>}
        <div className="flex flex-wrap gap-2 border-t pt-3">
          <Button variant="outline" disabled={pending} onClick={handlePrint}>
            <Printer className="mr-2 h-4 w-4" /> {t("print")}
          </Button>
          <Button variant="outline" disabled={pending || downloading} onClick={downloadPdf}><Download className="mr-2 h-4 w-4" />{t("downloadPdf")}</Button>
          {owner && isOpen && (
            <>
              {invoice.status === "draft" && (
                <Button variant="outline" asChild>
                  <Link href={`/dashboard/invoices/${id}/edit`}>
                    <Edit className="mr-2 h-4 w-4" /> {t("edit")}
                  </Link>
                </Button>
              )}
              <Button 
                variant="outline" 
                onClick={handleSendReminder}
                disabled={sendingReminder || invoice.status === "draft" || !customer?.phone}
                title={!customer?.phone ? t("noPhoneTooltip") : t("sendReminderTooltip")}
              >
                {sendingReminder ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <MessageCircle className="mr-2 h-4 w-4" />
                )}
                {t("reminder")}
              </Button>
              {canRecordPayment && invoice.currencyCode === "IDR" && (
                <InvoiceCheckout key={id} invoiceId={id} />
              )}
              {canRecordPayment && (
                <Button variant="outline" asChild>
                  <Link href={`/dashboard/payments/new?invoiceId=${id}`}>
                    <CreditCard className="mr-2 h-4 w-4" /> {t("recordPayment")}
                  </Link>
                </Button>
              )}
              {Number(invoice.total) === 0 && (
                <Button onClick={() => changeStatus("paid")} disabled={changingStatus}>
                  <CheckCircle className="mr-2 h-4 w-4" /> {t("markPaid")}
                </Button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Print styles to preserve backgrounds/colors */}
      {owner && !pending && <div className="print:hidden">
        <InvoiceEmailActions key={id} invoiceId={id} recipient={customer?.email}
          status={invoice.status} remaining={remainingBalance} dueDate={invoice.dueDate} />
      </div>}
      <style dangerouslySetInnerHTML={{ __html: `
        @media print {
          * { print-color-adjust: exact !important; -webkit-print-color-adjust: exact !important; }
          .print\\:hidden { display: none !important; }
          body { -webkit-print-color-adjust: exact; }
        }
      `}} />

      {/* Invoice Content - Printable */}
      {pending && <p id="printable-area" className="hidden print:block">{invoice.invoiceNumber} · {gateway("owner")}</p>}
      <div ref={printRef} id={pending ? undefined : "printable-area"} className="min-w-0 max-w-full overflow-x-auto print:overflow-visible">
        {renderedInvoiceHtml ? (
          /* ── Template-based rendering ── */
          <div style={{ maxWidth: 800, margin: '0 auto' }}>
            <div dangerouslySetInnerHTML={{ __html: renderedInvoiceHtml }} />

            {/* Payment summary (appended below template) */}
            {(totalPaid > 0 || totalCredited > 0) && (
              <div style={{ maxWidth: 800, margin: '0 auto', fontFamily: "'Segoe UI', sans-serif", padding: '0 40px' }}>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <div style={{ width: 300 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, color: '#16a34a' }}>
                      <span>{t("alreadyPaid")}</span>
                      <span>- {money(totalPaid)}</span>
                    </div>
                    {totalCredited > 0 && <div className="flex justify-between text-sm"><span>{tLedger("appliedAmount")}</span><span>− {money(totalCredited)}</span></div>}
                    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid #e5e7eb', fontWeight: 600, fontSize: 15 }}>
                      <span>{t("remainingBalance")}</span>
                      <span style={{ color: remainingBalance > 0 ? '#ea580c' : '#16a34a' }}>{money(remainingBalance)}</span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Signature Area */}
            <div style={{ maxWidth: 800, margin: '0 auto', fontFamily: "'Segoe UI', sans-serif", padding: '0 40px' }}>
              <div style={{ marginTop: 48, display: 'flex', justifyContent: 'space-between' }}>
                <div style={{ textAlign: 'center', width: '40%' }}>
                  <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 64 }}>{t("receiver")}</div>
                  <div style={{ borderTop: '1px solid #d1d5db', paddingTop: 8, fontSize: 13 }}>{t("signatureAndName")}</div>
                </div>
                <div style={{ textAlign: 'center', width: '40%' }}>
                  <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 64 }}>{t("regards")}</div>
                  <div style={{ borderTop: '1px solid #d1d5db', paddingTop: 8, fontSize: 13, fontWeight: 600 }}>{invoice.business?.name || 'BillKu'}</div>
                </div>
              </div>

              {/* Footer */}
              <div style={{ marginTop: 40, paddingTop: 20, borderTop: '1px solid #e5e7eb', textAlign: 'center' }}>
                <p style={{ fontSize: 12, color: '#9ca3af' }}>{t("thankYou")}</p>
                <p style={{ fontSize: 11, color: '#d1d5db', marginTop: 4 }}>{t("digitalInvoice")}</p>
              </div>
            </div>
          </div>
        ) : (
          /* ── Fallback: hardcoded layout (when no template exists) ── */
          <div style={{ maxWidth: 800, margin: '0 auto', fontFamily: "'Segoe UI', 'Helvetica Neue', Arial, sans-serif", color: '#1f2937', lineHeight: 1.6 }}>
            {/* Gradient Header */}
            <div style={{ background: 'linear-gradient(135deg, #0f766e 0%, #14b8a6 100%)', padding: '32px 40px', borderRadius: '12px 12px 0 0' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 3, color: '#ffffff', opacity: 0.8, marginBottom: 4 }}>Invoice</div>
                  <div style={{ fontSize: 26, fontWeight: 700, color: '#ffffff', letterSpacing: -0.5 }}>{invoice.invoiceNumber}</div>
                </div>
                <div style={{ textAlign: 'right', display: 'flex', alignItems: 'center', gap: 16 }}>
                  {invoice.business?.logoUrl && (
                    <img
                      src={invoice.business.logoUrl}
                      alt="Logo"
                      style={{ height: 56, width: 56, objectFit: 'contain', borderRadius: 8, background: '#fff', padding: 4 }}
                    />
                  )}
                  <div>
                    <div style={{ fontSize: 20, fontWeight: 700, color: '#ffffff' }}>{invoice.business?.name || 'BillKu'}</div>
                    {invoice.business?.address && (
                      <div style={{ fontSize: 12, color: '#ffffff', opacity: 0.8, marginTop: 2 }}>{invoice.business.address}</div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Body */}
            <div className="px-4 py-6 sm:px-10 sm:py-8 print:px-10 print:py-8" style={{ background: '#ffffff', border: '1px solid #e5e7eb', borderTop: 'none', borderRadius: '0 0 12px 12px' }}>
              {/* Status + Dates Row */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 32 }}>
                <div>
                  <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 2, color: '#6b7280', marginBottom: 8 }}>{t("billedTo")}</div>
                  <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 4 }}>{customer?.name || '—'}</div>
                  {customer?.address && <div style={{ fontSize: 13, color: '#6b7280' }}>{customer.address}</div>}
                  {customer?.phone && <div style={{ fontSize: 13, color: '#6b7280' }}>{customer.phone}</div>}
                  {customer?.email && <div style={{ fontSize: 13, color: '#6b7280' }}>{customer.email}</div>}
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ marginBottom: 12 }}>{getStatusBadge(invoice.status)}</div>
                  <div style={{ fontSize: 13, color: '#6b7280' }}>
                    <div style={{ marginBottom: 4 }}>
                      <span>{t("dateLabel")} </span>
                      <strong style={{ color: '#1f2937' }}>{formatDate(invoice.issueDate)}</strong>
                    </div>
                    <div>
                      <span>{t("dueDateLabel")} </span>
                      <strong style={{ color: '#dc2626' }}>{formatDate(invoice.dueDate)}</strong>
                    </div>
                  </div>
                </div>
              </div>

              {/* Items Table */}
              <div className="mb-6 max-w-full overflow-x-auto print:overflow-visible">
              <table className="w-full border-collapse">
                <thead>
                  <tr style={{ background: '#f1f5f9' }}>
                    <th className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', textAlign: 'left', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#64748b', fontWeight: 600, borderBottom: '2px solid #e2e8f0' }}>#</th>
                    <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#64748b', fontWeight: 600, borderBottom: '2px solid #e2e8f0' }}>{t("descriptionCol")}</th>
                    <th className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', textAlign: 'center', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#64748b', fontWeight: 600, borderBottom: '2px solid #e2e8f0' }}>{t("qtyCol")}</th>
                    <th className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', textAlign: 'right', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#64748b', fontWeight: 600, borderBottom: '2px solid #e2e8f0' }}>{t("unitPriceCol")}</th>
                    <th style={{ padding: '10px 12px', textAlign: 'right', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#64748b', fontWeight: 600, borderBottom: '2px solid #e2e8f0' }}>{t("amountCol")}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item: { id?: string; description: string; product?: { name: string }; qty: number; unitPrice: number; total: number }, index: number) => (
                    <tr key={item.id || index} style={{ background: index % 2 === 1 ? '#f8fafc' : 'transparent' }}>
                      <td className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', borderBottom: '1px solid #f1f5f9', fontSize: 13, color: '#94a3b8' }}>{index + 1}</td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid #f1f5f9', fontSize: 13, fontWeight: 500 }}>
                        <span className="wrap-anywhere">{item.description || item.product?.name || '—'}</span>
                        <span className="mt-1 block text-xs font-normal text-slate-600 tabular-nums sm:hidden print:hidden">{item.qty} × {money(item.unitPrice)}</span>
                      </td>
                      <td className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', borderBottom: '1px solid #f1f5f9', fontSize: 13, textAlign: 'center' }}>{item.qty}</td>
                      <td className="hidden sm:table-cell print:table-cell" style={{ padding: '10px 12px', borderBottom: '1px solid #f1f5f9', fontSize: 13, textAlign: 'right' }}>{money(item.unitPrice)}</td>
                      <td className="whitespace-nowrap tabular-nums" style={{ padding: '10px 12px', borderBottom: '1px solid #f1f5f9', fontSize: 13, textAlign: 'right', fontWeight: 600 }}>{money(item.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>

              {/* Totals */}
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <div style={{ width: 300 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, color: '#6b7280' }}>
                    <span>{t("subtotal")}</span>
                    <span style={{ color: '#1f2937' }}>{money(invoice.subtotal)}</span>
                  </div>
                  {invoice.taxEnabled && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, color: '#6b7280' }}>
                      <span>PPN ({invoice.taxRateBps / 100}%)</span>
                      <span style={{ color: '#1f2937' }}>{money(invoice.taxAmount)}</span>
                    </div>
                  )}
                  {invoice.discountAmount > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, color: '#16a34a' }}>
                      <span>{t("discount")}</span>
                      <span>- {money(invoice.discountAmount)}</span>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 0', marginTop: 8, borderTop: '2px solid #0f766e', fontSize: 18, fontWeight: 700 }}>
                    <span>{t("total")}</span>
                    <span style={{ color: '#0f766e' }}>{money(invoice.total)}</span>
                  </div>
                  {!pending && (totalPaid > 0 || totalCredited > 0) && (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, color: '#16a34a' }}>
                        <span>{t("alreadyPaid")}</span>
                        <span>- {money(totalPaid)}</span>
                      </div>
                    {totalCredited > 0 && <div className="flex justify-between text-sm"><span>{tLedger("appliedAmount")}</span><span>− {money(totalCredited)}</span></div>}
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid #e5e7eb', fontWeight: 600, fontSize: 15 }}>
                        <span>{t("remainingBalance")}</span>
                        <span style={{ color: remainingBalance > 0 ? '#ea580c' : '#16a34a' }}>{money(remainingBalance)}</span>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Bank Details */}
              {!pending && (invoice.business?.bankName || invoice.business?.bankAccountNumber) && (
                <div style={{ marginTop: 32, padding: '20px 24px', background: '#f0fdfa', borderRadius: 10, border: '1px solid #99f6e4' }}>
                  <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 2, color: '#0f766e', fontWeight: 600, marginBottom: 10 }}>{t("paymentInfo")}</div>
                  <div style={{ display: 'flex', gap: 40, fontSize: 13 }}>
                    {invoice.business.bankName && (
                      <div>
                        <div style={{ color: '#6b7280', marginBottom: 2 }}>{t("bank")}</div>
                        <div style={{ fontWeight: 600 }}>{invoice.business.bankName}</div>
                      </div>
                    )}
                    {invoice.business.bankAccountNumber && (
                      <div>
                        <div style={{ color: '#6b7280', marginBottom: 2 }}>{t("accountNumber")}</div>
                        <div style={{ fontWeight: 600 }}>{invoice.business.bankAccountNumber}</div>
                      </div>
                    )}
                    {invoice.business.bankAccountName && (
                      <div>
                        <div style={{ color: '#6b7280', marginBottom: 2 }}>{t("accountName")}</div>
                        <div style={{ fontWeight: 600 }}>{invoice.business.bankAccountName}</div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Notes */}
              {invoice.notes && (
                <div style={{ marginTop: 24, padding: '16px 20px', background: '#fefce8', borderRadius: 8, border: '1px solid #fde68a' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: '#92400e', marginBottom: 4 }}>{t("notes")}</div>
                  <div style={{ fontSize: 13, color: '#78350f' }}>{invoice.notes}</div>
                </div>
              )}

              {/* Signature Area */}
              <div style={{ marginTop: 48, display: 'flex', justifyContent: 'space-between' }}>
                <div style={{ textAlign: 'center', width: '40%' }}>
                  <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 64 }}>{t("receiver")}</div>
                  <div style={{ borderTop: '1px solid #d1d5db', paddingTop: 8, fontSize: 13 }}>{t("signatureAndName")}</div>
                </div>
                <div style={{ textAlign: 'center', width: '40%' }}>
                  <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 64 }}>{t("regards")}</div>
                  <div style={{ borderTop: '1px solid #d1d5db', paddingTop: 8, fontSize: 13, fontWeight: 600 }}>{invoice.business?.name || 'BillKu'}</div>
                </div>
              </div>

              {/* Footer */}
              <div style={{ marginTop: 40, paddingTop: 20, borderTop: '1px solid #e5e7eb', textAlign: 'center' }}>
                <p style={{ fontSize: 12, color: '#9ca3af' }}>{t("thankYou")}</p>
                <p style={{ fontSize: 11, color: '#d1d5db', marginTop: 4 }}>{t("digitalInvoice")}</p>
              </div>
            </div>
          </div>
        )}
      </div>

      {owner && ["sent", "partial", "paid"].includes(invoice.status) && <>
        <InvoiceMarginCard key={"margin:" + detailRevision} invoiceId={id} />
        <InvoiceDeliveryProgress key={"delivery:" + detailRevision} invoiceId={id} />
        <InvoiceReturns key={"returns:" + detailRevision} invoiceId={id} refresh={refreshAfterReturn} />
      </>}

      <InvoiceCreditNotes readOnly={!owner} invoiceId={id} customerId={invoice.customerId} currencyCode={invoice.currencyCode}
        digits={digits} available={isOpen ? remainingBalance : 0} notes={invoice.creditNotes ?? []} refresh={loadData} />

      {owner && <div className="space-y-2 print:hidden"><Button variant="outline" aria-expanded={historyOpen} onClick={() => setHistoryOpen(open => !open)}>{td("history")}</Button>
        {historyOpen && <ReminderHistory id={id} revision={historyRevision} />}</div>}

      {/* Payment History - Hidden on print */}
      <Card className="print:hidden">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <CreditCard className="h-5 w-5" />
            {t("paymentHistory")}
          </CardTitle>
          {canRecordPayment && (
            <Button size="sm" asChild>
              <Link href={`/dashboard/payments/new?invoiceId=${id}`}>
                <Plus className="mr-2 h-4 w-4" /> {t("recordPayment")}
              </Link>
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {overpaid > 0 && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-3">
              <p className="font-medium">{t("overpayment", { amount: money(overpaid) })}</p>
              {owner && <Button asChild variant="outline" className="min-h-11">
                <Link href={"/dashboard/payments/customer-balances?source=" + encodeURIComponent(id)}>{balance("manage")}</Link>
              </Button>}
            </div>
          )}
          {payments.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              <CreditCard className="h-12 w-12 mx-auto mb-4 opacity-50" />
              <p>{t("noPayments")}</p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("dateColumn")}</TableHead>
                  <TableHead>{t("methodColumn")}</TableHead>
                  <TableHead className="text-right">{t("amountColumn")}</TableHead>
                  <TableHead>{t("notesColumn")}</TableHead>
                  {owner && <TableHead>{tReceipt("column")}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((payment: { id: string; date: string; method: string; amount: number; note?: string; receiptPublicId?: string | null; fromCustomerBalance?: boolean }) => (
                  <TableRow key={payment.id}>
                    <TableCell>{formatDate(payment.date)}</TableCell>
                    <TableCell>
                      <Badge variant="outline">
                        {payment.fromCustomerBalance ? balance("method") : payment.method || "—"}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-medium text-green-600">
                      {money(payment.amount)}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {payment.note || "—"}
                    </TableCell>
                    {owner && <TableCell>{payment.receiptPublicId
                      ? <CustomerDocumentLinks publicId={payment.receiptPublicId} kind="receipt" /> : "—"}</TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Print Styles */}
      <style jsx global>{`
        @media print {
          @page {
            size: portrait;
            margin: 15mm;
          }
          body * {
            visibility: hidden;
          }
          #printable-area,
          #printable-area * {
            visibility: visible;
          }
          #printable-area {
            position: absolute;
            left: 0;
            top: 0;
            width: 100%;
            padding: 1rem;
          }
          .print\\:hidden {
            display: none !important;
          }
        }
      `}</style>
    </div>
  );
}
