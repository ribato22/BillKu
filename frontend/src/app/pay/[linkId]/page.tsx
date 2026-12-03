'use client';

import { useCallback, useEffect, useState, use } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { API_BASE_URL } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { checkoutInvoicePath } from '@/lib/checkout-origin';
import { formatMoney } from '@/lib/money';
import { receiptPath } from '@/lib/receipts';
import { useLocale, useTranslations } from 'next-intl';
import { Clock, CheckCircle, XCircle, Loader2, ArrowLeft, ExternalLink, ReceiptText } from 'lucide-react';

interface PaymentLinkData {
  id: string;
  paymentUrl: string | null;
  amount: string;
  status: 'ACTIVE' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  expiresAt: string;
  paidAt?: string;
  receiptPublicId?: string | null;
  provider: string;
  isSandbox: boolean;
  invoice: {
    publicId?: string | null;
    invoiceNumber: string;
    issueDate: string;
    dueDate: string;
    subtotal: string;
    total: string;
    status: string;
    totalPaid: string;
    totalCredited: string;
    remaining: string;
    currencyMinorUnit: number;
    currencyCode: string;
    items: Array<{
      description: string;
      qty: string;
      unitPrice: string;
      total: string;
    }>;
  };
  customer: {
    name: string;
  };
  business: {
    name: string;
    address?: string;
  };
}

function checkoutUrl(link: PaymentLinkData) {
  return link.status === 'ACTIVE' && new Date(link.expiresAt).getTime() > Date.now() ? link.paymentUrl : null;
}

export default function PaymentPage({
  params,
}: {
  params: Promise<{ linkId: string }>;
}) {
  const { linkId } = use(params);
  return <PublicPayment key={linkId} linkId={linkId} />;
}

function PublicPayment({ linkId }: { linkId: string }) {
  const t = useTranslations('payLink');
  const bill = useTranslations('customerInvoice');
  const receipt = useTranslations('paymentReceipt');
  const locale = useLocale();

  const [data, setData] = useState<PaymentLinkData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [checking, setChecking] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [awaiting, setAwaiting] = useState(false);
  const [invoiceOrigin, setInvoiceOrigin] = useState<string | null>(null);

  const loadPaymentLink = useCallback(async (signal?: AbortSignal): Promise<PaymentLinkData> => {
    const response = await fetch(`${API_BASE_URL}/pay/${encodeURIComponent(linkId)}`, { cache: 'no-store', credentials: 'omit', signal });
    if (!response.ok) throw new Error(t(response.status === 404 ? 'linkNotFound' : 'generalError'));
    const link: PaymentLinkData = await response.json();
    if (link.status === 'ACTIVE' && Date.parse(link.expiresAt) <= Date.now()) {
      return { ...link, status: 'EXPIRED', paymentUrl: null };
    }
    return link;
  }, [linkId, t]);

  useEffect(() => {
    const controller = new AbortController();
    const returned = new URLSearchParams(window.location.search).get('return') === '1';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    async function refresh() {
      try {
        const result = await loadPaymentLink(controller.signal);
        if (controller.signal.aborted) return;
        setInvoiceOrigin(checkoutInvoicePath(linkId));
        setData(result);
        setError(null);
        const waiting = returned && result.status === 'ACTIVE';
        setAwaiting(waiting);
        if (waiting && ++attempts < 12) timer = setTimeout(refresh, 5000);
      } catch (err) {
        if (!controller.signal.aborted) {
          setData(null);
          setError(err instanceof Error ? err.message : t('failedLoadPayment'));
        }
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [linkId, loadPaymentLink, t, refreshCount]);

  const activeExpiry = data?.status === 'ACTIVE' ? data.expiresAt : null;
  useEffect(() => {
    if (!activeExpiry) return;
    const deadline = Date.parse(activeExpiry);
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    function scheduleExpiry() {
      const delay = deadline - Date.now();
      if (delay > 0) {
        timer = setTimeout(scheduleExpiry, Math.min(delay, 2_147_483_647));
      } else {
        setData(current => current?.status === 'ACTIVE' && current.expiresAt === activeExpiry
          ? { ...current, status: 'EXPIRED', paymentUrl: null } : current);
      }
    }
    scheduleExpiry();
    return () => clearTimeout(timer);
  }, [activeExpiry]);

  async function startCheckout() {
    setChecking(true);
    try {
      const current = await loadPaymentLink();
      setData(current);
      setError(null);
      const url = checkoutUrl(current);
      if (url) window.location.assign(url);
    } catch {
      setError(t('failedLoadPayment'));
    } finally {
      setChecking(false);
    }
  }

  function formatCurrency(amount: string, currencyCode: string = 'IDR'): string {
    return formatMoney(Number(amount), currencyCode, data?.invoice.currencyMinorUnit);
  }

  function formatDate(date: string): string {
    return new Date(date).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
  }

  function getTimeRemaining(expiresAt: string): string {
    const now = new Date();
    const expiry = new Date(expiresAt);
    const diff = expiry.getTime() - now.getTime();
    
    if (diff <= 0) return t('expired');
    
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    
    if (hours > 24) {
      const days = Math.floor(hours / 24);
      return t('daysHoursRemaining', { days, hours: hours % 24 });
    }
    return t('hoursMinutesRemaining', { hours, minutes });
  }

  if (!data && !error) {
    return (
      <div className="min-h-screen bg-linear-to-br from-gray-50 to-gray-100 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="h-12 w-12 animate-spin text-primary-600 mx-auto mb-4" />
          <p className="text-gray-600">{t('loadingPayment')}</p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="min-h-screen bg-linear-to-br from-gray-50 to-gray-100 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-xl p-8 max-w-md w-full text-center">
          <XCircle className="h-16 w-16 text-red-500 mx-auto mb-4" />
          <h1 className="text-2xl font-bold text-gray-900 mb-2">
            {t('invalidLink')}
          </h1>
          <p className="text-gray-600">
            {error || t('linkNotFoundOrExpired')}
          </p>
          {error !== t('linkNotFound') && <button type="button" className="mt-4 underline"
            onClick={() => setRefreshCount(n => n + 1)}>{bill('refresh')}</button>}
        </div>
      </div>
    );
  }

  const isPaid = data.status === 'PAID';
  const isExpired = data.status === 'EXPIRED';
  const isActive = data.status === 'ACTIVE' && Boolean(data.paymentUrl);
  const invoicePath = data.invoice.publicId ? '/i/' + encodeURIComponent(data.invoice.publicId) : invoiceOrigin;
  const money = (amount: string) => formatCurrency(amount, data.invoice.currencyCode);
  const showBalance = data.invoice.remaining !== undefined &&
    !(data.invoice.status === 'paid' && Number(data.invoice.remaining) > 0);

  return (
    <main className="min-h-screen bg-muted/70 text-foreground">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <Image src="/icons/icon-192x192.png" alt="" width={32} height={32} />
            <div>
              <p className="font-semibold tracking-tight">BillKu</p>
              <p className="text-xs text-muted-foreground">{t('paymentPage')}</p>
            </div>
          </div>
          {data.isSandbox && <span className="rounded-md border px-2 py-1 text-xs font-medium">{t('sandboxMode')}</span>}
        </div>
      </header>

      <div className="mx-auto grid max-w-5xl items-start gap-4 px-3 py-4 sm:px-6 sm:py-8 md:grid-cols-[minmax(0,3fr)_minmax(17rem,2fr)] md:gap-6">
        <section aria-labelledby="payment-summary" className="min-w-0 rounded-xl border bg-card p-5 shadow-sm sm:p-6 md:col-start-2 md:row-start-1">
          <h1 id="payment-summary" className="text-xl font-semibold tracking-tight">{t('paymentSummary')}</h1>
          <p className="mt-1 truncate text-sm text-muted-foreground" title={data.business.name}>{data.business.name} · {data.invoice.invoiceNumber}</p>

          {isPaid && <div role="status" className="mt-4 flex items-start gap-2 text-primary">
            <CheckCircle aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
            <div><p className="font-semibold">{t('paymentSuccess')}</p>
              {data.paidAt && <p className="text-sm text-muted-foreground">{t('paidOn', { date: formatDate(data.paidAt) })}</p>}
            </div>
          </div>}
          {isExpired && <div role="status" className="mt-4 flex items-start gap-2">
            <Clock aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
            <div><p className="font-semibold">{t('linkExpired')}</p><p className="text-sm text-muted-foreground">{t('requestNewLink')}</p></div>
          </div>}
          {!isPaid && !isExpired && !isActive && <div role="status" className="mt-4 flex items-start gap-2">
            <XCircle aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
            <div><p className="font-semibold">{t('linkInactive')}</p>
              {data.status === 'CANCELLED' && <p className="text-sm text-muted-foreground">{t('linkCancelled')}</p>}
            </div>
          </div>}
          {isActive && awaiting && <div role="status" className="mt-4 rounded-md bg-muted p-3 text-sm">
            <p className="font-semibold">{bill('checking')}</p><p>{bill('checkHint')}</p>
          </div>}

          <dl className="mt-5 space-y-2">
            <div className="mb-3">
              <dt className="text-sm font-medium text-muted-foreground">{bill('linkAmount')}</dt>
              <dd className="break-words text-3xl font-semibold tracking-tight text-primary tabular-nums">{money(data.amount)}</dd>
            </div>
            {Number(data.invoice.totalPaid) > 0 && <div className="flex flex-wrap justify-between gap-x-3 text-sm">
              <dt className="text-muted-foreground">{bill('cash')}</dt><dd className="tabular-nums">{money(data.invoice.totalPaid)}</dd>
            </div>}
            {Number(data.invoice.totalCredited) > 0 && <div className="flex flex-wrap justify-between gap-x-3 text-sm">
              <dt className="text-muted-foreground">{bill('credit')}</dt><dd className="tabular-nums">{money(data.invoice.totalCredited)}</dd>
            </div>}
            {showBalance && <div className="flex flex-wrap justify-between gap-x-3 text-sm font-medium">
              <dt>{bill('due')}</dt><dd className="tabular-nums">{money(data.invoice.remaining)}</dd>
            </div>}
          </dl>

          <div className="mt-4">
            {isActive && <Button type="button" onClick={startCheckout} disabled={checking} className="min-h-11 w-full">
              {t('payNow')}{checking ? <Loader2 aria-hidden="true" className="animate-spin" /> : <ExternalLink aria-hidden="true" />}
            </Button>}
            {isPaid && data.receiptPublicId ? <Button asChild className="min-h-11 w-full">
              <Link href={receiptPath(data.receiptPublicId)} prefetch={false}><ReceiptText aria-hidden="true" />{receipt('open')}</Link>
            </Button> : !isActive && invoicePath && <Button asChild variant="outline" className="min-h-11 w-full">
              <Link href={invoicePath} prefetch={false}><ArrowLeft aria-hidden="true" />{isPaid ? receipt('viewInvoice') : t('backToInvoice')}</Link>
            </Button>}
            {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
          </div>

          <div className="mt-4 border-t pt-3 text-sm">
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="text-muted-foreground">{t('method')}</span><span>{data.provider}</span>
            </div>
            {isActive && <p className="mt-2 flex items-center gap-2 text-muted-foreground">
              <Clock aria-hidden="true" className="size-4 shrink-0" />{getTimeRemaining(data.expiresAt)}
            </p>}
            <button type="button" className="mt-1 inline-flex min-h-11 items-center rounded-sm font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-primary" onClick={() => setRefreshCount(n => n + 1)}>
              {bill('refresh')}
            </button>
          </div>
        </section>

        <section aria-labelledby="checkout-invoice" className="min-w-0 rounded-xl border bg-card p-5 shadow-sm sm:p-6 md:col-start-1 md:row-start-1">
          <h2 id="checkout-invoice" className="break-words text-xl font-semibold tracking-tight">{data.invoice.invoiceNumber}</h2>
          <p className="mt-1 break-words font-medium">{data.business.name}</p>
          {data.business.address && <p className="mt-1 break-words text-sm text-muted-foreground">{data.business.address}</p>}
          <dl className="my-5 flex flex-wrap justify-between gap-x-5 gap-y-2 border-y py-3 text-sm">
            <div className="min-w-0"><dt className="text-muted-foreground">{t('billTo')}</dt><dd className="break-words font-medium">{data.customer.name}</dd></div>
            <div><dt className="text-muted-foreground">{t('dueDate')}</dt><dd className="font-medium">{formatDate(data.invoice.dueDate)}</dd></div>
          </dl>
          <table className="w-full text-left text-sm">
            <thead className="border-b text-muted-foreground">
              <tr><th scope="col" className="pb-2 font-medium">{t('itemCol')}</th>
                <th scope="col" className="hidden pb-2 font-medium sm:table-cell">{t('qtyCol')}</th>
                <th scope="col" className="hidden pb-2 text-right font-medium sm:table-cell">{t('priceCol')}</th>
                <th scope="col" className="pb-2 text-right font-medium">{t('totalCol')}</th></tr>
            </thead>
            <tbody className="divide-y">
              {data.invoice.items.map((item, index) => <tr key={index}>
                <td className="py-2.5 pr-2 align-top [overflow-wrap:anywhere]">{item.description}
                  <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums sm:hidden">{item.qty} × {money(item.unitPrice)}</span>
                </td>
                <td className="hidden py-2.5 align-top tabular-nums sm:table-cell">{item.qty}</td>
                <td className="hidden py-2.5 text-right align-top tabular-nums sm:table-cell">{money(item.unitPrice)}</td>
                <td className="py-2.5 pl-2 text-right align-top font-medium whitespace-nowrap tabular-nums">{money(item.total)}</td>
              </tr>)}
            </tbody>
          </table>
          <dl className="mt-4 space-y-2 border-t pt-3 text-sm">
            <div className="flex justify-between gap-2"><dt>{t('subtotal')}</dt><dd className="tabular-nums">{money(data.invoice.subtotal)}</dd></div>
            <div className="flex justify-between gap-2 text-base font-semibold"><dt>{t('total')}</dt><dd className="tabular-nums">{money(data.invoice.total)}</dd></div>
          </dl>
        </section>
      </div>
    </main>
  );
}
