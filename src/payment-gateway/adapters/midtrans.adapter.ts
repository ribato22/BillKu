import {
  ConflictException,
  Injectable,
  Logger,
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PaymentGatewayProvider } from '@prisma/client';
import * as crypto from 'crypto';
import {
  PaymentAdapter,
  CreatePaymentParams,
  PaymentLinkResult,
  PaymentStatus,
  WebhookResult,
  CancelOutcome,
} from './payment-adapter.interface';

interface MidtransCredentials {
  serverKey: string;
  clientKey?: string;
  merchantId?: string;
  isSandbox: boolean;
}

interface MidtransSnapResponse {
  token: string;
  redirect_url: string;
}

interface MidtransNotification {
  transaction_time: string;
  settlement_time?: string;
  transaction_status: string;
  transaction_id: string;
  status_message: string;
  status_code: string;
  signature_key: string;
  payment_type: string;
  order_id: string;
  merchant_id: string;
  gross_amount: string;
  fraud_status?: string;
  currency: string;
}

@Injectable()
export class MidtransAdapter implements PaymentAdapter {
  private readonly logger = new Logger(MidtransAdapter.name);

  readonly provider = PaymentGatewayProvider.MIDTRANS;

  private getBaseUrl(isSandbox: boolean): string {
    return isSandbox ? 'https://app.sandbox.midtrans.com' : 'https://app.midtrans.com';
  }

  private getApiUrl(isSandbox: boolean): string {
    return isSandbox ? 'https://api.sandbox.midtrans.com' : 'https://api.midtrans.com';
  }

  private sandboxNotificationUrl(): string | undefined {
    const origin = process.env.MIDTRANS_SANDBOX_NOTIFICATION_ORIGIN;
    if (!origin) return undefined;
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || origin.includes(',')) {
      throw new ServiceUnavailableException('Origin notifikasi Midtrans Sandbox harus berupa origin HTTPS.');
    }
    return new URL('/api/v1/webhooks/midtrans', url).href;
  }

  async createPaymentLink(
    params: CreatePaymentParams,
    credentials: MidtransCredentials,
  ): Promise<PaymentLinkResult> {
    const { serverKey, isSandbox } = credentials;
    const baseUrl = this.getBaseUrl(isSandbox);
    const notificationUrl = isSandbox ? this.sandboxNotificationUrl() : undefined;

    // Calculate expiry time
    const expiryMinutes = params.expiryDuration || 1440; // Default 24 hours
    const start = new Date(Math.floor(Date.now() / 1000) * 1000);
    const jakartaTime = new Date(start.getTime() + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
    const expiresAt = new Date(start.getTime() + expiryMinutes * 60000);

    const payload = {
      transaction_details: {
        order_id: params.externalId,
        gross_amount: params.amount,
      },
      customer_details: {
        first_name: params.customerName,
        email: params.customerEmail || undefined,
        phone: params.customerPhone || undefined,
      },
      item_details: [
        {
          id: params.invoiceId,
          price: params.amount,
          quantity: 1,
          name: params.description.substring(0, 50), // Max 50 chars
        },
      ],
      expiry: {
        start_time: jakartaTime + ' +0700',
        unit: 'minutes',
        duration: expiryMinutes,
      },
      callbacks: {
        finish: params.redirectUrl,
      },
    };

    try {
      const response = await fetch(`${baseUrl}/snap/v1/transactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from(serverKey + ':').toString('base64')}`,
          ...(notificationUrl && { 'X-Override-Notification': notificationUrl }),
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(`Midtrans API error: ${response.status}`);
      }

      const data = (await response.json()) as MidtransSnapResponse;

      return {
        success: true,
        externalId: params.externalId,
        paymentUrl: data.redirect_url,
        expiresAt,
        rawResponse: data,
      };
    } catch (error) {
      this.logger.error('Failed to create Midtrans payment link', error);
      throw error;
    }
  }

  async cancelPaymentLink(paymentUrl: string, credentials: MidtransCredentials): Promise<CancelOutcome> {
    const base = this.getBaseUrl(credentials.isSandbox);
    const token = new URL(paymentUrl).pathname.split('/').filter(Boolean).pop();
    if (!token || !/^[a-zA-Z0-9_-]+$/.test(token)) {
      throw new ConflictException('Token tautan pembayaran tidak dikenali.');
    }
    const response = await fetch(`${base}/snap/v1/transactions/${token}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(credentials.serverKey + ':').toString('base64')}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    const data = (await response.json()) as { canceled_at?: string; error_messages?: string[] };
    if (response.ok && data.canceled_at) return 'cancelled';
    if (data.error_messages?.includes('token already canceled')) return 'cancelled';
    if (data.error_messages?.includes('Transaction is on progress')) return 'in_progress';
    if (data.error_messages?.includes('token not found')) return 'not_found';
    throw new BadGatewayException('Midtrans belum mengonfirmasi pembatalan tautan.');
  }

  async getPaymentStatus(
    externalId: string,
    credentials: { serverKey: string; isSandbox: boolean },
  ): Promise<PaymentStatus | null> {
    const { serverKey, isSandbox } = credentials;
    const apiUrl = this.getApiUrl(isSandbox);

    try {
      const response = await fetch(`${apiUrl}/v2/${encodeURIComponent(externalId)}/status`, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Basic ${Buffer.from(serverKey + ':').toString('base64')}`,
        },
      });

      const data = (await response.json()) as MidtransNotification;
      if ((response.ok || response.status === 404) && data.status_code === '404') return null;
      if (!response.ok) {
        throw new BadGatewayException('Status transaksi Midtrans belum dapat diverifikasi.');
      }

      const status = this.mapTransactionStatus(data);
      const timestamp = data.settlement_time || data.transaction_time;
      const paidAt = timestamp && new Date(timestamp.replace(' ', 'T') + '+07:00');
      return {
        externalId: data.order_id,
        status,
        currency: data.currency,
        paidAt: status === 'paid' && paidAt && Number.isFinite(paidAt.getTime()) ? paidAt : undefined,
        paidAmount: this.parseRupiah(data.gross_amount),
        paymentMethod: data.payment_type,
      };
    } catch (error) {
      this.logger.error('Failed to get Midtrans payment status', error);
      throw new ServiceUnavailableException('Status transaksi Midtrans belum dapat diverifikasi.');
    }
  }

  validateWebhook(
    payload: unknown,
    _signature: string | undefined,
    credentials: { serverKey: string; signatureSecretKey?: string | null },
  ): boolean {
    if (!payload || typeof payload !== 'object') return false;
    const notification = payload as Partial<MidtransNotification>;
    const { order_id, status_code, gross_amount, signature_key } = notification;
    if (
      typeof order_id !== 'string' ||
      typeof status_code !== 'string' ||
      typeof gross_amount !== 'string' ||
      typeof signature_key !== 'string' ||
      !/^[0-9a-f]{128}$/i.test(signature_key)
    )
      return false;
    const signingKey = credentials.signatureSecretKey ?? credentials.serverKey;
    const signatureString = order_id + status_code + gross_amount + signingKey;
    const expectedSignature = crypto.createHash('sha512').update(signatureString).digest();

    return crypto.timingSafeEqual(expectedSignature, Buffer.from(signature_key, 'hex'));
  }

  parseWebhookPayload(payload: unknown): WebhookResult {
    if (!payload || typeof payload !== 'object') return { isValid: false };
    const { order_id, gross_amount } = payload as Partial<MidtransNotification>;
    const amount = this.parseRupiah(gross_amount);
    return {
      isValid: typeof order_id === 'string' && !!order_id && amount !== undefined,
      externalId: order_id,
      paidAmount: amount,
    };
  }

  private parseRupiah(amount: unknown): number | undefined {
    if (typeof amount !== 'string' || !/^\d+(?:\.0+)?$/.test(amount)) return undefined;
    const value = Number(amount);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }

  private mapTransactionStatus(
    transaction: MidtransNotification,
  ): 'pending' | 'paid' | 'expired' | 'cancelled' | 'failed' {
    switch (transaction.transaction_status) {
      case 'capture':
      case 'settlement':
        return transaction.status_code === '200' &&
          (transaction.fraud_status === undefined || transaction.fraud_status === 'accept')
          ? 'paid'
          : 'pending';
      case 'expire':
        return 'expired';
      case 'cancel':
        return 'cancelled';
      case 'deny':
      case 'failure':
        return 'failed';
      case 'pending':
      default:
        return 'pending';
    }
  }
}
