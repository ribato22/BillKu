import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import type { JwtStrategy } from '../auth/jwt.strategy';
import type { BaileysAdapter } from './adapters/baileys.adapter';
import { WhatsAppGateway } from './whatsapp.gateway';

jest.mock('./adapters/baileys.adapter', () => ({ BaileysAdapter: jest.fn() }));

it('shows pairing status to the signed-in business while its session is current', async () => {
  const jwt = new JwtService({ secret: 'fixture-only' });
  const sessions = { validate: jest.fn().mockResolvedValue({ businessId: 'shop', role: 'owner' }) };
  const adapter = {
    isConnected: () => false,
    getPhoneNumber: () => null,
    getQRCode: () => 'example-pairing',
  };
  const client = {
    handshake: { auth: { token: jwt.sign({ sub: 'owner' }) } },
    join: jest.fn(),
    emit: jest.fn(),
  };
  const gateway = new WhatsAppGateway(adapter as unknown as BaileysAdapter, jwt, sessions as unknown as JwtStrategy);
  await gateway.handleSubscribe(client as unknown as Socket, { businessId: 'shop' });
  expect(client.join).toHaveBeenCalledWith('business:shop');
  expect(client.emit).toHaveBeenCalledWith('whatsapp:status', {
    isConnected: false,
    phoneNumber: null,
    qr: 'example-pairing',
  });

  sessions.validate.mockResolvedValue({ businessId: 'shop', role: 'staff' });
  await gateway.handleSubscribe(client as unknown as Socket, { businessId: 'shop' });
  expect(client.join).toHaveBeenCalledTimes(1);
  expect(client.emit).toHaveBeenCalledTimes(1);

  sessions.validate.mockRejectedValue(new Error('Session ended'));
  await gateway.handleSubscribe(client as unknown as Socket, { businessId: 'shop' });
  expect(client.join).toHaveBeenCalledTimes(1);
  expect(client.emit).toHaveBeenCalledTimes(1);
});
