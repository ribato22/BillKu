import { Injectable, Logger } from '@nestjs/common';
import { isEmail } from 'class-validator';
import { escapeHtml } from '../pdf/escape-html';
import * as nodemailer from 'nodemailer';

export interface EmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}

export interface SmtpConfig { host: string; port: number; user: string; pass: string; from: string }
interface BusinessSmtp { smtpHost: string | null; smtpPort: number | null; smtpUser: string | null; smtpPass: string | null; smtpFrom: string | null }
export interface DeliveryResult { success: boolean; messageId?: string; error?: string }

function isLoopback(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname.toLowerCase());
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  private getServerSmtpOptions() {
    const port = Number(process.env.SMTP_PORT || '587');
    return {
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    };
  }

  async sendPasswordResetEmail(email: string, resetToken: string): Promise<boolean> {
    try {
      const frontend = new URL(process.env.FRONTEND_URL || '');
      const localHttp = frontend.protocol === 'http:' && isLoopback(frontend.hostname);
      if (frontend.protocol !== 'https:' && !localHttp) {
        this.logger.warn('Password reset email requires a secure frontend URL');
        return false;
      }
      const link = new URL('/reset-password', frontend.origin);
      link.hash = new URLSearchParams({ token: resetToken }).toString();
      const message = {
        subject: 'Atur ulang kata sandi BillKu',
        text: `Gunakan tautan berikut untuk mengatur ulang kata sandi BillKu Anda.\n\n${link.href}\n\nJika Anda tidak meminta perubahan ini, abaikan email ini.`,
      };
      if (process.env.RESEND_API_KEY) {
        if (!process.env.RECOVERY_EMAIL_FROM?.trim()) {
          this.logger.warn('Password reset email requires a verified sender');
          return false;
        }
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({ ...message, from: process.env.RECOVERY_EMAIL_FROM, to: [email] }),
        });
        if (!response.ok) {
          this.logger.warn(`Recovery email provider returned HTTP ${response.status}`);
        }
        return response.ok;
      }
      const smtp = this.getServerSmtpOptions();
      if (!smtp.host || !smtp.auth.user || !smtp.auth.pass ||
          !Number.isInteger(smtp.port) || smtp.port < 1 || smtp.port > 65535) {
        this.logger.warn('Password reset email requires a configured mail provider');
        return false;
      }
      const transport = nodemailer.createTransport({
        ...smtp,
        requireTLS: !smtp.secure && !isLoopback(smtp.host),
      });
      const result = await transport.sendMail({
        ...message,
        from: process.env.SMTP_FROM || smtp.auth.user,
        to: email,
      });
      return result.accepted.length === 1;
    } catch {
      this.logger.warn('Password reset email could not be sent');
      return false;
    }
  }

  billingConfig(business?: BusinessSmtp): SmtpConfig | undefined {
    const useBusiness = business && (business.smtpHost || business.smtpUser || business.smtpPass);
    const host = useBusiness ? business.smtpHost : process.env.SMTP_HOST;
    const user = useBusiness ? business.smtpUser : process.env.SMTP_USER;
    const pass = useBusiness ? business.smtpPass : process.env.SMTP_PASS;
    const port = useBusiness ? business.smtpPort ?? 587 : Number(process.env.SMTP_PORT || 587);
    const from = (useBusiness ? business.smtpFrom : process.env.SMTP_FROM) || user;
    if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { host, user, pass, port, from };
  }

  async send(options: EmailOptions, config = this.billingConfig()): Promise<DeliveryResult> {
    if (!config) return { success: false, error: 'SMTP belum dikonfigurasi.' };
    return this.sendWithConfig(options, config);
  }

  async sendWithConfig(options: EmailOptions, config: SmtpConfig): Promise<DeliveryResult> {
    if (!isEmail(options.to)) return { success: false, error: 'Alamat email penerima tidak valid.' };
    try {
      const secure = config.port === 465;
      const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure,
        requireTLS: !secure && !(process.env.NODE_ENV !== 'production' && isLoopback(config.host)),
        auth: { user: config.user, pass: config.pass }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
      });
      const result = await transport.sendMail({ ...options, from: config.from });
      if (result.accepted.length === 1) return { success: true, messageId: result.messageId };
    } catch {
      this.logger.warn('Billing SMTP delivery failed.');
    }
    return { success: false, error: 'Server SMTP belum menerima email. Periksa konfigurasi pengiriman.' };
  }

  async sendBillingEmail(params: {
    to: string; customerName: string; businessName: string; invoiceNumber: string;
    total: string; remaining: string; dueDate: string; invoiceUrl: string; daysOverdue?: number; pdfBuffer?: Buffer;
  }, config: SmtpConfig): Promise<DeliveryResult> {
    const subject = params.daysOverdue === undefined ? 'Faktur ' + params.invoiceNumber : 'Pengingat faktur ' + params.invoiceNumber;
    const lines = [
      'Halo ' + params.customerName + ',',
      subject + ' dari ' + params.businessName,
      'Total faktur: ' + params.total,
      'Sisa tagihan: ' + params.remaining,
      'Jatuh tempo: ' + params.dueDate,
    ];
    if (params.daysOverdue !== undefined) lines.push('Keterlambatan: ' + params.daysOverdue + ' hari');
    return this.sendWithConfig({
      to: params.to, subject: subject + ' — ' + params.businessName,
      text: lines.join('\n') + '\n\nLihat faktur: ' + params.invoiceUrl,
      html: lines.map(line => '<p>' + escapeHtml(line) + '</p>').join('') + '<p><a href="' + escapeHtml(params.invoiceUrl) + '">Lihat faktur</a></p>',
      attachments: params.pdfBuffer ? [{ filename: 'Invoice-' + params.invoiceNumber + '.pdf', content: params.pdfBuffer, contentType: 'application/pdf' }] : undefined,
    }, config);
  }

  /**
   * Send payment receipt email
   */
  async sendPaymentReceiptEmail(params: {
    to: string;
    businessName: string;
    customerName: string;
    invoiceNumber: string;
    amountPaid: string;
    paymentDate: string;
    paymentMethod: string;
  }): Promise<{ success: boolean; messageId?: string }> {
    const html = `
      <div style="font-family:'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:20px">
        <div style="background:linear-gradient(135deg,#11998e 0%,#38ef7d 100%);color:white;padding:30px;border-radius:12px 12px 0 0">
          <h1 style="margin:0;font-size:20px">${params.businessName}</h1>
          <p style="opacity:0.8;margin:5px 0 0">Konfirmasi Pembayaran</p>
        </div>
        <div style="padding:30px;border:1px solid #eee;border-top:none;border-radius:0 0 12px 12px">
          <p>Halo <strong>${params.customerName}</strong>,</p>
          <p>Pembayaran Anda telah kami terima. Terima kasih!</p>
          <div style="background:#f0fff4;border-radius:8px;padding:20px;margin:20px 0;border-left:4px solid #38ef7d">
            <p style="margin:0"><strong>No. Invoice:</strong> ${params.invoiceNumber}</p>
            <p style="margin:8px 0 0"><strong>Jumlah:</strong> ${params.amountPaid}</p>
            <p style="margin:8px 0 0"><strong>Tanggal:</strong> ${params.paymentDate}</p>
            <p style="margin:8px 0 0"><strong>Metode:</strong> ${params.paymentMethod}</p>
          </div>
          <div style="text-align:center;margin:20px 0">
            <span style="font-size:48px">✅</span>
            <p style="color:#38ef7d;font-weight:bold;font-size:16px">LUNAS</p>
          </div>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p style="color:#999;font-size:12px;text-align:center">Dikirim melalui BillKu</p>
        </div>
      </div>
    `;

    return this.send({
      to: params.to,
      subject: `Pembayaran Diterima - Invoice ${params.invoiceNumber}`,
      html,
    });
  }

}
