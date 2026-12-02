import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

describe('password reset email', () => {
  const email = 'owner@example.test';
  const token = 'sample+opaque/token';
  const service = new EmailService();

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'production',
      RESEND_API_KEY: '',
      RECOVERY_EMAIL_FROM: '',
      FRONTEND_URL: 'https://billku.example.test',
      SMTP_HOST: 'mail.example.test',
      SMTP_PORT: '587',
      SMTP_USER: 'account@example.test',
      SMTP_PASS: 'test-password',
      SMTP_FROM: 'BillKu <recovery@example.test>',
    });
    mockSendMail.mockResolvedValue({ accepted: [email] });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('delivers an encoded reset link to the account email through the configured relay', async () => {
    expect(service.isPasswordRecoveryConfigured()).toBe(true);
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(true);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'mail.example.test',
      requireTLS: true,
    }));
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: 'BillKu <recovery@example.test>',
      to: email,
      text: expect.stringContaining('https://billku.example.test/reset-password#token=sample%2Bopaque%2Ftoken'),
    }));
  });

  it('allows the loopback frontend used by local Docker installations', async () => {
    process.env.FRONTEND_URL = 'http://127.0.0.1:4001';
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(true);
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining('http://127.0.0.1:4001/reset-password#token='),
    }));
  });

  it.each([
    ['production', 'http://billku.example.test'],
    ['development', 'http://billku.example.test'],
    ['production', ''],
  ])('declines an unsuitable %s frontend URL (%s)', async (environment, frontendUrl) => {
    process.env.NODE_ENV = environment;
    process.env.FRONTEND_URL = frontendUrl;
    expect(service.isPasswordRecoveryConfigured()).toBe(false);
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('does not use preview delivery when server SMTP is unconfigured', async () => {
    delete process.env.SMTP_HOST;
    expect(service.isPasswordRecoveryConfigured()).toBe(false);
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it('keeps recovery unavailable for incomplete sender configuration', async () => {
    process.env.SMTP_PORT = 'bad';
    expect(service.isPasswordRecoveryConfigured()).toBe(false);
    process.env.SMTP_PORT = '587';
    process.env.RESEND_API_KEY = 'test-only';
    expect(service.isPasswordRecoveryConfigured()).toBe(false);
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('returns a delivery failure when no recipient is accepted', async () => {
    mockSendMail.mockResolvedValue({ accepted: [] });
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
  });

  it('handles relay failure without returning its diagnostic to the caller', async () => {
    mockSendMail.mockRejectedValue(new Error('relay unavailable'));
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
  });

  it('sends recovery over HTTPS on hosts with outbound SMTP disabled', async () => {
    process.env.RESEND_API_KEY = 'test-only';
    process.env.RECOVERY_EMAIL_FROM = 'BillKu <recovery@example.test>';
    delete process.env.SMTP_HOST;
    expect(service.isPasswordRecoveryConfigured()).toBe(true);
    const send = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ id: 'accepted' }));
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(true);
    const [endpoint, options] = send.mock.calls[0];
    expect(endpoint).toBe('https://api.resend.com/emails');
    expect(options).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-only' } });
    expect(JSON.parse(String(options?.body))).toMatchObject({
      from: process.env.RECOVERY_EMAIL_FROM, to: [email],
      text: expect.stringContaining('/reset-password#token=sample%2Bopaque%2Ftoken'),
    });
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('reports delivery failure when the HTTPS provider rejects the message', async () => {
    process.env.RESEND_API_KEY = 'test-only';
    process.env.RECOVERY_EMAIL_FROM = 'recovery@example.test';
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
    await expect(service.sendPasswordResetEmail(email, token)).resolves.toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });
});
