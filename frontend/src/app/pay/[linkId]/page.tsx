'use client';

import { useCallback, useEffect, useState, use } from 'react';
import Link from 'next/link';
import { API_BASE_URL } from '@/lib/auth';
import { formatMoney } from '@/lib/money';
import { receiptPath } from '@/lib/receipts';
import { useTranslations } from 'next-intl';
import { CreditCard, Clock, CheckCircle, XCircle, Loader2, Building2, FileText, AlertCircle, ExternalLink } from 'lucide-react';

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

  const [data, setData] = useState<PaymentLinkData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [checking, setChecking] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [awaiting, setAwaiting] = useState(false);

  const loadPaymentLink = useCallback(async (signal?: AbortSignal): Promise<PaymentLinkData> => {
    const response = await fetch(`${API_BASE_URL}/pay/${encodeURIComponent(linkId)}`, { cache: 'no-store', credentials: 'omit', signal });
    if (!response.ok) throw new Error(t(response.status === 404 ? 'linkNotFound' : 'generalError'));
    return response.json();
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
  }, [loadPaymentLink, t, refreshCount]);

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
    return new Date(date).toLocaleDateString('id-ID', {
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

  const isExpired = data.status === 'EXPIRED' || (data.status === 'ACTIVE' && new Date(data.expiresAt) < new Date());
  const isPaid = data.status === 'PAID';
  const isCancelled = data.status === 'CANCELLED';
  const isActive = data.status === 'ACTIVE' && !isExpired && Boolean(data.paymentUrl);

  return (
    <div className="min-h-screen bg-linear-to-br from-blue-50 via-white to-purple-50">
      {/* Header */}
      <div className="bg-white border-b">
        <div className="max-w-4xl mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-primary-600 rounded-lg flex items-center justify-center">
              <CreditCard className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="font-bold text-gray-900">BillKu</h1>
              <p className="text-xs text-gray-500">{t('paymentPage')}</p>
            </div>
          </div>
          {data.isSandbox && (
            <span className="px-3 py-1 bg-yellow-100 text-yellow-800 text-xs font-medium rounded-full">
              {t('sandboxMode')}
            </span>
          )}
        </div>
      </div>

      <div className="max-w-4xl mx-auto px-4 py-8">
        {/* Status Banner */}
        {isActive && awaiting && <div role="status" className="mb-6 rounded-xl border bg-white p-4">
          <p className="font-semibold">{bill('checking')}</p><p>{bill('checkHint')}</p>
        </div>}
        {isPaid && (
          <div className="mb-6 bg-green-50 border border-green-200 rounded-xl p-4 flex items-center gap-3">
            <CheckCircle className="h-6 w-6 text-green-600" />
            <div>
              <p className="font-semibold text-green-800">{t('paymentSuccess')}</p>
              <p className="text-sm text-green-600">
                {t('paidOn', { date: data.paidAt ? formatDate(data.paidAt) : 'N/A' })}
              </p>
              {data.receiptPublicId ? (
                <Link href={receiptPath(data.receiptPublicId)} prefetch={false} className="mt-2 inline-block font-medium text-green-800 underline underline-offset-4">
                  {receipt('open')}
                </Link>
              ) : data.invoice.publicId && (
                <Link href={'/i/' + encodeURIComponent(data.invoice.publicId)} prefetch={false} className="mt-2 inline-block font-medium text-green-800 underline underline-offset-4">
                  {receipt('viewInvoice')}
                </Link>
              )}
            </div>
          </div>
        )}

        {isExpired && !isPaid && (
          <div className="mb-6 bg-red-50 border border-red-200 rounded-xl p-4 flex items-center gap-3">
            <XCircle className="h-6 w-6 text-red-600" />
            <div>
              <p className="font-semibold text-red-800">{t('linkExpired')}</p>
              <p className="text-sm text-red-600">
                {t('requestNewLink')}
              </p>
            </div>
          </div>
        )}

        {isCancelled && (
          <div className="mb-6 bg-gray-50 border border-gray-200 rounded-xl p-4 flex items-center gap-3">
            <AlertCircle className="h-6 w-6 text-gray-600" />
            <div>
              <p className="font-semibold text-gray-800">{t('paymentCancelled')}</p>
              <p className="text-sm text-gray-600">
                {t('linkCancelled')}
              </p>
            </div>
          </div>
        )}

        <div className="grid md:grid-cols-3 gap-6">
          {/* Invoice Details */}
          <div className="md:col-span-2 space-y-6">
            {/* Invoice Card */}
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="bg-linear-to-r from-primary-600 to-primary-700 px-6 py-4 text-white">
                <div className="flex items-center gap-3">
                  <FileText className="h-6 w-6" />
                  <h2 className="text-lg font-semibold">Invoice {data.invoice.invoiceNumber}</h2>
                </div>
              </div>
              
              <div className="p-6 space-y-4">
                {/* Business Info */}
                <div className="flex items-start gap-3 pb-4 border-b">
                  <Building2 className="h-5 w-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="font-semibold text-gray-900">{data.business.name}</p>
                    {data.business.address && (
                      <p className="text-sm text-gray-600">{data.business.address}</p>
                    )}
                  </div>
                </div>

                {/* Invoice Meta */}
                <div className="grid grid-cols-2 gap-4 text-sm">
                  <div>
                    <p className="text-gray-500">{t('billTo')}</p>
                    <p className="font-medium text-gray-900">{data.customer.name}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-gray-500">{t('dueDate')}</p>
                    <p className="font-medium text-gray-900">{formatDate(data.invoice.dueDate)}</p>
                  </div>
                </div>

                {/* Items Table */}
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-2 text-left text-gray-600">{t('itemCol')}</th>
                        <th className="px-4 py-2 text-center text-gray-600">{t('qtyCol')}</th>
                        <th className="px-4 py-2 text-right text-gray-600">{t('priceCol')}</th>
                        <th className="px-4 py-2 text-right text-gray-600">{t('totalCol')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {data.invoice.items.map((item, index) => (
                        <tr key={index}>
                          <td className="px-4 py-3 text-gray-900">{item.description}</td>
                          <td className="px-4 py-3 text-center text-gray-600">{item.qty}</td>
                          <td className="px-4 py-3 text-right text-gray-600">
                            {formatCurrency(item.unitPrice, data.invoice.currencyCode)}
                          </td>
                          <td className="px-4 py-3 text-right font-medium text-gray-900">
                            {formatCurrency(item.total, data.invoice.currencyCode)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Totals */}
                <div className="bg-gray-50 rounded-lg p-4">
                  <div className="flex justify-between items-center">
                    <span className="text-gray-600">{t('subtotal')}</span>
                    <span className="text-gray-900">{formatCurrency(data.invoice.subtotal, data.invoice.currencyCode)}</span>
                  </div>
                  <div className="flex justify-between items-center mt-2 pt-2 border-t border-gray-200">
                    <span className="text-lg font-bold text-gray-900">{t('total')}</span>
                    <span className="text-lg font-bold text-primary-600">
                      {formatCurrency(data.invoice.total, data.invoice.currencyCode)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Payment Action Card */}
          <div className="space-y-4">
            <div className="bg-white rounded-2xl shadow-lg p-6 sticky top-8">
              <h3 className="font-semibold text-gray-900 mb-4">{t('paymentSummary')}</h3>
              
              <div className="space-y-3 mb-6">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">{bill('linkAmount')}</span>
                  <span className="font-semibold text-gray-900">
                    {formatCurrency(data.amount, data.invoice.currencyCode)}
                  </span>
                </div>
                {data.invoice.totalPaid !== undefined && <div className="flex justify-between text-sm">
                  <span>{bill('cash')}</span><span>{formatCurrency(data.invoice.totalPaid, data.invoice.currencyCode)}</span>
                </div>}
                {Number(data.invoice.totalCredited) > 0 && <div className="flex justify-between text-sm">
                  <span>{bill('credit')}</span><span>{formatCurrency(data.invoice.totalCredited, data.invoice.currencyCode)}</span>
                </div>}
                {data.invoice.remaining !== undefined && !(data.invoice.status === 'paid' && Number(data.invoice.remaining) > 0) &&
                  <div className="flex justify-between text-sm font-semibold">
                    <span>{bill('due')}</span><span>{formatCurrency(data.invoice.remaining, data.invoice.currencyCode)}</span>
                  </div>}
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">{t('method')}</span>
                  <span className="text-gray-900">{data.provider}</span>
                </div>
                {isActive && (
                  <div className="flex items-center gap-2 text-sm text-orange-600">
                    <Clock className="h-4 w-4" />
                    <span>{getTimeRemaining(data.expiresAt)}</span>
                  </div>
                )}
              </div>

              {isActive && (
                <button
                  type="button"
                  onClick={startCheckout}
                  disabled={checking}
                  className="w-full flex items-center justify-center gap-2 px-6 py-3 bg-linear-to-r from-primary-600 to-primary-700 text-white font-semibold rounded-xl hover:from-primary-700 hover:to-primary-800 transition-all shadow-lg hover:shadow-xl"
                >
                  {t('payNow')}
                  {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
                </button>
              )}

              {isPaid && (
                <div className="text-center py-3 bg-green-50 rounded-xl">
                  <CheckCircle className="h-8 w-8 text-green-600 mx-auto mb-2" />
                  <p className="font-semibold text-green-800">{t('alreadyPaid')}</p>
                </div>
              )}

              {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
              <button type="button" className="mt-3 text-sm underline" onClick={() => setRefreshCount(n => n + 1)}>
                {bill('refresh')}
              </button>

              {!isActive && !isPaid && (
                <div className="text-center py-3 bg-gray-50 rounded-xl">
                  <XCircle className="h-8 w-8 text-gray-400 mx-auto mb-2" />
                  <p className="text-gray-600">{t('linkInactive')}</p>
                </div>
              )}
            </div>

            {/* Security Note */}
            <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 text-sm">
              <p className="text-blue-800">
                <strong>{t('secureTrusted')}</strong>
              </p>
              <p className="text-blue-600 mt-1">
                {t('secureDescription', { provider: data.provider })}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div className="border-t bg-white mt-12">
        <div className="max-w-4xl mx-auto px-4 py-6 text-center text-sm text-gray-500">
          <p>{t('poweredBy')} <strong>BillKu</strong> - {t('tagline')}</p>
        </div>
      </div>
    </div>
  );
}
