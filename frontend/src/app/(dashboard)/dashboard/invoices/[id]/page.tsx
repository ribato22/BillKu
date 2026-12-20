"use client";

import { useEffect, useState, useRef, use } from "react";
import Link from "next/link";
import Image from "next/image";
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
import { changeInvoiceStatus, isInvoiceVersionConflict } from "@/lib/invoice-list";
import { onCustomerLinksChange } from "@/lib/customer-link-events";
import { useAuth } from "@/components/auth-provider";
import { paymentGatewayService } from "@/lib/services/payment-gateway";

import { formatMoney, minorUnits } from "@/lib/money";
import { InvoiceRefundSummary } from "@/components/invoice-refund-summary";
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
  const tEdit = useTranslations("invoiceEdit");
  const tReceipt = useTranslations("paymentReceipt");
  const tInvoice = useTranslations("invoices");
  const bill = useTranslations("customerInvoice");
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
  const [statusWarning, setStatusWarning] = useState("");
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

  function refreshAfterBalanceChange() {
    // A failed read must not leave a payment action for the old balance.
    setInvoice(null);
    setLoading(true);
    return loadData();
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
      setStatusWarning("");
      const res = await changeInvoiceStatus(invoice, status);
      if (!res || await isInvoiceVersionConflict(res)) {
        setStatusWarning(res ? tEdit("issueConflict") : t("failedLoadInvoice"));
        // The read in finally must succeed before status actions become available again.
        setInvoice(null);
        setLoading(true);
        return;
      }
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const updated = body?.data;
        if (updated?.id === id && updated.status === status) {
          setInvoice({ ...invoice, status: updated.status, updatedAt: updated.updatedAt,
            publicId: updated.publicId === undefined ? invoice.publicId : updated.publicId });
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
      {statusWarning && <p role="alert">{statusWarning}</p>}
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
        {statusWarning && <p role="alert" className="border-l-2 border-destructive pl-3 text-sm font-medium">{statusWarning}</p>}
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
          <div className="mx-auto max-w-[800px] bg-white text-[#152e2c] [color-scheme:light]">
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
                    <InvoiceRefundSummary invoice={invoice} />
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
          <article className="bk-paper mx-auto max-w-[800px] space-y-6 p-4 [overflow-wrap:anywhere] sm:p-9 print:p-0">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-5">
              <div className="flex min-w-0 flex-1 basis-36 items-center gap-3">
                {invoice.business?.logoUrl && (
                  <Image unoptimized width={48} height={48} src={invoice.business.logoUrl} alt="" className="size-12 shrink-0 rounded bg-white object-contain p-1" />
                )}
                <div className="min-w-0">
                  <p className="text-lg font-bold tracking-tight">{invoice.business?.name || "BillKu"}</p>
                  {invoice.business?.address && <p className="text-sm text-muted-foreground">{invoice.business.address}</p>}
                </div>
              </div>
              <div className="ms-auto max-w-full text-end">
                <h2 className="bk-title">{t("documentTitle")}</h2>
                <p className="bk-code mt-1 text-sm text-muted-foreground">{invoice.invoiceNumber}</p>
              </div>
            </header>

            <div className="flex flex-wrap justify-between gap-4 text-sm">
              <div className="min-w-0 flex-1 basis-32">
                <p className="text-muted-foreground">{t("billedTo")}</p>
                <p className="mb-1 text-base font-semibold">{customer?.name || "—"}</p>
                {customer?.address && <p>{customer.address}</p>}
                {customer?.phone && <p>{customer.phone}</p>}
                {customer?.email && <p>{customer.email}</p>}
              </div>
              <div className="ms-auto space-y-1 text-right">
                {getStatusBadge(invoice.status)}
                <p>{t("dateLabel")} <strong>{formatDate(invoice.issueDate)}</strong></p>
                <p>{t("dueDateLabel")} <strong>{formatDate(invoice.dueDate)}</strong></p>
              </div>
            </div>

            <div className="max-w-full overflow-x-auto print:overflow-visible">
              <table className="w-full text-right text-sm tabular-nums [&_td]:py-3 [&_td+td]:pl-3 [&_th]:py-2 [&_th]:font-medium [&_th+th]:pl-3">
                <thead className="border-y text-muted-foreground">
                  <tr>
                    <th scope="col" className="hidden text-left sm:table-cell print:table-cell">#</th>
                    <th scope="col" className="text-left">{t("descriptionCol")}</th>
                    <th scope="col" className="hidden sm:table-cell print:table-cell">{t("qtyCol")}</th>
                    <th scope="col" className="hidden sm:table-cell print:table-cell">{t("unitPriceCol")}</th>
                    <th scope="col">{t("amountCol")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-b">
                  {items.map((item: { id?: string; description: string; product?: { name: string }; qty: number; unitPrice: number; total: number }, index: number) => (
                    <tr key={item.id || index} className="align-top print:break-inside-avoid">
                      <td className="hidden text-left text-muted-foreground sm:table-cell print:table-cell">{index + 1}</td>
                      <td className="text-left font-medium">
                        {item.description || item.product?.name || "—"}
                        <span className="mt-1 block text-xs font-normal text-muted-foreground sm:hidden print:hidden">{item.qty} × {money(item.unitPrice)}</span>
                      </td>
                      <td className="hidden sm:table-cell print:table-cell">{item.qty}</td>
                      <td className="hidden sm:table-cell print:table-cell">{money(item.unitPrice)}</td>
                      <td className="font-semibold">{money(item.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bk-amount ms-auto max-w-sm space-y-2 text-sm print:break-inside-avoid [&>div]:flex [&>div]:justify-between [&>div]:gap-3 [&_span:last-child]:text-right">
              <div><span>{t("subtotal")}</span><span>{money(invoice.subtotal)}</span></div>
              {invoice.discountAmount > 0 && <>
                <div><span>{t("discount")}</span><span>- {money(invoice.discountAmount)}</span></div>
                <div><span>{bill("afterDiscount")}</span><span>{money(invoice.subtotal - invoice.discountAmount)}</span></div>
              </>}
              {(invoice.taxEnabled || invoice.taxAmount > 0 || invoice.discountAmount > 0) && <div>
                <span>{invoice.taxEnabled ? `PPN (${invoice.taxRateBps / 100}%)` : bill("tax")}</span>
                <span>{money(invoice.taxAmount)}</span>
              </div>}
              <div className="bk-total pt-3 text-lg"><span>{t("total")}</span><span>{money(invoice.total)}</span></div>
              {!pending && (totalPaid > 0 || totalCredited > 0) && <>
                <div><span>{t("alreadyPaid")}</span><span>- {money(totalPaid)}</span></div>
                {totalCredited > 0 && <div><span>{tLedger("appliedAmount")}</span><span>− {money(totalCredited)}</span></div>}
                <div className="bk-total pt-3 text-base text-primary"><span>{t("remainingBalance")}</span><span>{money(remainingBalance)}</span></div>
                <InvoiceRefundSummary invoice={invoice} />
              </>}
            </div>

            {!pending && (invoice.business?.bankName || invoice.business?.bankAccountNumber) && (
              <section className="rounded bg-secondary p-4 text-sm text-secondary-foreground print:break-inside-avoid">
                <h3 className="mb-3 font-semibold">{t("paymentInfo")}</h3>
                <dl className="flex flex-wrap gap-x-8 gap-y-3 [&_dd]:font-semibold">
                  {invoice.business.bankName && <div><dt>{t("bank")}</dt><dd>{invoice.business.bankName}</dd></div>}
                  {invoice.business.bankAccountNumber && <div><dt>{t("accountNumber")}</dt><dd className="bk-code">{invoice.business.bankAccountNumber}</dd></div>}
                  {invoice.business.bankAccountName && <div><dt>{t("accountName")}</dt><dd>{invoice.business.bankAccountName}</dd></div>}
                </dl>
              </section>
            )}
            {invoice.notes && <section className="bk-perforation pt-4 text-sm">
              <h3 className="mb-1 font-semibold">{t("notes")}</h3>
              <p className="whitespace-pre-wrap">{invoice.notes}</p>
            </section>}
            <div className="flex justify-between gap-4 pt-3 text-center text-sm print:break-inside-avoid">
              <div className="w-2/5"><p>{t("receiver")}</p><p className="mt-16 border-t pt-2">{t("signatureAndName")}</p></div>
              <div className="w-2/5"><p>{t("regards")}</p><p className="mt-16 border-t pt-2 font-semibold">{invoice.business?.name || "BillKu"}</p></div>
            </div>
            <footer className="bk-perforation pt-4 text-center print:break-inside-avoid">
              <p className="font-editorial text-2xl italic">{t("thankYou")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("digitalInvoice")}</p>
            </footer>
          </article>
        )}
      </div>

      {owner && ["sent", "partial", "paid"].includes(invoice.status) && <>
        <InvoiceMarginCard key={"margin:" + detailRevision} invoiceId={id} />
        <InvoiceDeliveryProgress key={"delivery:" + detailRevision} invoiceId={id} />
        <InvoiceReturns key={"returns:" + detailRevision} invoiceId={id} refresh={refreshAfterBalanceChange} />
      </>}

      <InvoiceCreditNotes readOnly={!owner} invoiceId={id} customerId={invoice.customerId} currencyCode={invoice.currencyCode}
        digits={digits} available={isOpen ? remainingBalance : 0} notes={invoice.creditNotes ?? []} refresh={refreshAfterBalanceChange} />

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
