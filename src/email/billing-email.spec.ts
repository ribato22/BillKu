import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail })) }));

describe('billing email delivery', () => {
  const options = { to: 'customer@example.test', subject: 'Invoice', html: 'Saldo Rp600.000' };
  const config = { host: 'mail.example.test', port: 587, from: 'office@example.test', user: 'office', pass: 'fixture' };
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '' });
    sendMail.mockResolvedValue({ accepted: [], messageId: 'preview' });
  });
  afterEach(() => { jest.clearAllMocks(); jest.restoreAllMocks(); });

  it('reports an unconfigured relay without creating a preview receipt', async () => {
    await expect(new EmailService().send(options)).resolves.toMatchObject({ success: false });
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it('requires SMTP acceptance and uses TLS on the business relay', async () => {
    const service = new EmailService();
    await expect(service.sendWithConfig(options, config)).resolves.toMatchObject({ success: false });
    sendMail.mockResolvedValue({ accepted: [options.to], messageId: 'accepted' });
    await expect(service.sendWithConfig(options, config)).resolves.toMatchObject({ success: true, messageId: 'accepted' });
    expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: config.host, requireTLS: true }));
  });
});
