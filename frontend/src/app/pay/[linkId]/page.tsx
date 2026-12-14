'use client';

import { use, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { API_BASE_URL } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { PublicDocumentStatus } from '@/components/public-document-status';
import { readPublicJson, type PublicReadState } from '@/lib/public-read';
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
  pendingPosting?: boolean;
  receiptPublicId?: string | null;
  provider: string;
  isSandbox: boolean;
  invoice: {
    pendingPosting?: boolean;
    accessible?: boolean;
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
  return !link.pendingPosting && !link.invoice.pendingPosting && link.status === 'ACTIVE' && new Date(link.expiresAt).getTime() > Date.now() ? link.paymentUrl : null;
}

type Confirmation = 'CHECKING' | 'PENDING' | 'WAIT' | 'UNAVAILABLE' | 'FAILED' | 'EXPIRED' | 'CANCELLED';

// This endpoint only verifies an existing transaction. Never replay the POST
// on a lost response or use a redirect parameter as evidence of settlement.
async function checkMidtrans(endpoint: string, signal: AbortSignal): Promise<Confirmation | 'PAID'> {
  const attempt = new AbortController();
  const abort = () => attempt.abort();
  const timeout = setTimeout(abort, 12000);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(endpoint + '/check', {
      method: 'POST', signal: attempt.signal, cache: 'no-store', credentials: 'omit',
    });
    if (response.status === 429) return 'WAIT';
    if (!response.ok) return 'UNAVAILABLE';
    const status = (await response.json())?.data?.status;
    switch (status) {
      case 'PAID': case 'PENDING': case 'WAIT': case 'FAILED': case 'EXPIRED': case 'CANCELLED': return status;
      default: return 'UNAVAILABLE';
    }
  } catch {
    return 'UNAVAILABLE';
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

async function readPaymentLink(endpoint: string, signal: AbortSignal, onRetry?: () => void) {
  const result = await readPublicJson<PaymentLinkData>(endpoint, signal, onRetry);
  if ('error' in result) return result;
  const link = result.value;
  if (!link?.business || !link.customer || !Array.isArray(link.invoice?.items)) return { error: 'failed' } as const;
  if (link.pendingPosting) {
    return { value: { ...link, status: 'PAID' as const, paymentUrl: null, receiptPublicId: null } };
  }
  if (link.status === 'ACTIVE' && Date.parse(link.expiresAt) <= Date.now()) {
    return { value: { ...link, status: 'EXPIRED' as const, paymentUrl: null } };
  }
  return result;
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
  const gateway = useTranslations('pendingGateway');
  const receipt = useTranslations('paymentReceipt');
  const read = useTranslations('publicRead');
  const locale = useLocale();

  const [data, setData] = useState<PaymentLinkData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<PublicReadState>('loading');

  const [checking, setChecking] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const nextCheck = useRef(0);
  const [invoiceOrigin, setInvoiceOrigin] = useState<string | null>(null);
  const checkout = useRef<AbortController | null>(null);
  const endpoint = `${API_BASE_URL}/pay/${encodeURIComponent(linkId)}`;

  useEffect(() => {
    const controller = new AbortController();
    const returned = new URLSearchParams(window.location.search).get('return') === '1';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let finalCheck = false;
    async function refresh() {
      const result = await readPaymentLink(endpoint, controller.signal, () => setState('retrying'));
      if (controller.signal.aborted) return;
      if ('error' in result) {
        setData(null);
        setState(result.error);
        return;
      }
      const link = result.value;
      setInvoiceOrigin(checkoutInvoicePath(linkId));
      setData(link);
      setError(null);
      if (!returned || link.provider !== 'MIDTRANS' || link.status === 'PAID' || link.invoice.pendingPosting) {
        setConfirmation(null);
        return;
      }
      // A recently expired link can still settle. Only a fresh read can
      // reveal the receipt and the exact balance (or a closed-period hold).
      if (attempts++ === 0) {
        if (Date.now() < nextCheck.current) {
          setConfirmation('WAIT');
        } else {
          nextCheck.current = Date.now() + 15000;
          setConfirmation('CHECKING');
          const status = await checkMidtrans(endpoint, controller.signal);
          if (controller.signal.aborted) return;
          setConfirmation(status === 'PAID' ? 'PENDING' : status);
          finalCheck = status === 'EXPIRED' || status === 'CANCELLED' || status === 'FAILED';
          if (status === 'PAID' || finalCheck) {
            await refresh();
            return;
          }
        }
      }
      if (!finalCheck && attempts < 12) timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); checkout.current?.abort(); };
  }, [linkId, endpoint, refreshCount]);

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
    if (checkout.current || confirmation) return;
    const controller = new AbortController();
    checkout.current = controller;
    setChecking(true);
    try {
      const result = await readPaymentLink(endpoint, controller.signal);
      if (controller.signal.aborted) return;
      if ('error' in result) {
        if (result.error === 'missing') {
          setData(null);
          setState('missing');
        } else setError(read(result.error));
        return;
      }
      const current = result.value;
      setData(current);
      setError(null);
      const url = checkoutUrl(current);
      if (url) window.location.assign(url);
    } catch {
      setError(t('failedLoadPayment'));
    } finally {
      checkout.current = null;
      setChecking(false);
    }
  }

  function formatCurrency(amount: string, currencyCode: string = 'IDR'): string {
    return formatMoney(amount, currencyCode, data?.invoice.currencyMinorUnit);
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

  if (!data) {
    return <PublicDocumentStatus state={state} missing={t('invalidLink')} missingHint={t('linkNotFound')}
      retry={() => { setState('loading'); setRefreshCount(n => n + 1); }} />;
  }

  const isPaid = data.status === 'PAID';
  const isExpired = data.status === 'EXPIRED';
  const pending = data.pendingPosting || data.invoice.pendingPosting;
  const isActive = !pending && !confirmation && data.status === 'ACTIVE' && Boolean(data.paymentUrl);
  const invoicePath = data.invoice.publicId ? '/i/' + encodeURIComponent(data.invoice.publicId)
    : data.invoice.accessible === false || isPaid ? null : invoiceOrigin;
  const money = (amount: string) => formatCurrency(amount, data.invoice.currencyCode);
  const showBalance = !pending && !confirmation && data.invoice.remaining !== undefined &&
    !(data.invoice.status === 'paid' && Number(data.invoice.remaining) > 0);
  const english = locale.startsWith('en');
  const confirmationMessages = {
    CHECKING: gateway('checking'),
    PENDING: bill('checking'),
    WAIT: bill('checking'),
    UNAVAILABLE: english ? 'Could not reach Midtrans' : 'Midtrans belum dapat dihubungi',
    FAILED: english ? 'Midtrans reported a failed payment' : 'Midtrans melaporkan pembayaran gagal',
    EXPIRED: t('linkExpired'),
    CANCELLED: t('linkInactive'),
  };
  const terminal = confirmation === 'FAILED' || confirmation === 'EXPIRED' || confirmation === 'CANCELLED';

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
              {data.pendingPosting && <p className="mt-1 text-sm text-foreground">{gateway('customer')}</p>}
              {data.paidAt && <p className="text-sm text-muted-foreground">{t('paidOn', { date: formatDate(data.paidAt) })}</p>}
            </div>
          </div>}
          {pending && !data.pendingPosting && <div role="status" className="mt-4 rounded-md bg-muted p-3 text-sm">
            <p className="font-semibold">{gateway('label')}</p><p>{gateway('customer')}</p>
          </div>}
          {!pending && !confirmation && isExpired && <div role="status" className="mt-4 flex items-start gap-2">
            <Clock aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
            <div><p className="font-semibold">{t('linkExpired')}</p><p className="text-sm text-muted-foreground">{t('requestNewLink')}</p></div>
          </div>}
          {!pending && !confirmation && !isPaid && !isExpired && !isActive && <div role="status" className="mt-4 flex items-start gap-2">
            <XCircle aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
            <div><p className="font-semibold">{t('linkInactive')}</p>
              {data.status === 'CANCELLED' && <p className="text-sm text-muted-foreground">{t('linkCancelled')}</p>}
            </div>
          </div>}
          {confirmation && <div role="status" className="mt-4 space-y-1 rounded-md bg-muted p-3 text-sm">
            <p className="font-semibold">{confirmationMessages[confirmation]}</p>
            <p>{terminal
              ? english ? 'If you were charged, contact the seller before paying again.' : 'Jika dana sudah terpotong, hubungi penjual sebelum membayar lagi.'
              : english ? 'Do not pay again. Refresh the status in 15 seconds.' : 'Jangan bayar lagi. Perbarui status dalam 15 detik.'}</p>
          </div>}

          <dl className="mt-5 space-y-2">
            {(!pending || isPaid) && <div className="mb-3">
              <dt className="text-sm font-medium text-muted-foreground">{data.pendingPosting ? gateway('received') : bill('linkAmount')}</dt>
              <dd className="break-words text-3xl font-semibold tracking-tight text-primary tabular-nums">{money(data.amount)}</dd>
            </div>}
            {!pending && !confirmation && Number(data.invoice.totalPaid) > 0 && <div className="flex flex-wrap justify-between gap-x-3 text-sm">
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
              {t('payNow')}{checking ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : <ExternalLink aria-hidden="true" />}
            </Button>}
            {isPaid && data.receiptPublicId ? <Button asChild className="min-h-11 w-full">
              <Link href={receiptPath(data.receiptPublicId)} prefetch={false}><ReceiptText aria-hidden="true" />{receipt('open')}</Link>
            </Button> : !isActive && !confirmation && invoicePath && <Button asChild variant="outline" className="min-h-11 w-full">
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
            <button type="button" disabled={confirmation === 'CHECKING'} className="mt-1 inline-flex min-h-11 items-center rounded-sm font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60" onClick={() => setRefreshCount(n => n + 1)}>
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
