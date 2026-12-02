import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import makeWASocket from '@whiskeysockets/baileys';
import { BaileysAdapter } from './adapters/baileys.adapter';

jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(),
  Browsers: { ubuntu: () => ['Test'] },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => undefined }),
  proto: { WebMessageInfo: { Status: { DELIVERY_ACK: 3, READ: 4 } } },
}));

it('accepts only sends with a provider message ID and distinguishes delivery from read acknowledgements', async () => {
  const before = process.env.WHATSAPP_SESSION_DIR;
  const directory = mkdtempSync(resolve('node_modules', 'billku-wa-test-'));
  process.env.WHATSAPP_SESSION_DIR = directory;
  jest.useFakeTimers();
  const events = new EventEmitter();
  const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'ABC123' } });
  const end = jest.fn();
  (makeWASocket as jest.Mock).mockReturnValue({ ev: events, sendMessage, end });
  const adapter = new BaileysAdapter();
  try {
    expect(await adapter.sendMessage('shop', '0800000000', 'uji')).toMatchObject({
      success: false,
      retryable: true,
    });
    const connecting = adapter.connect('shop');
    await jest.advanceTimersByTimeAsync(2100);
    await connecting;
    events.emit('connection.update', { connection: 'open' });
    expect(await adapter.sendMessage('shop', '0800000000', 'uji', 'ABC123')).toMatchObject({
      success: true,
      messageId: 'ABC123',
    });
    expect(sendMessage).toHaveBeenCalledWith(
      '62800000000@s.whatsapp.net',
      { text: 'uji' },
      { messageId: 'ABC123' },
    );
    sendMessage.mockResolvedValue(undefined);
    expect((await adapter.sendMessage('shop', '0800000000', 'uji')).success).toBe(false);
    const receipt = jest.fn();
    adapter.on('receipt', receipt);
    events.emit('messages.update', [
      { key: { fromMe: true, id: 'ABC123' }, update: { status: 2 } },
      { key: { fromMe: true, id: 'ABC123' }, update: { status: 3 } },
      { key: { fromMe: true, id: 'ABC123' }, update: { status: 4 } },
    ]);
    expect(receipt.mock.calls.map(([event]) => event)).toEqual([
      { businessId: 'shop', messageId: 'ABC123', status: 'DELIVERED' },
      { businessId: 'shop', messageId: 'ABC123', status: 'READ' },
    ]);
  } finally {
    await adapter.onModuleDestroy();
    jest.useRealTimers();
    if (before === undefined) delete process.env.WHATSAPP_SESSION_DIR;
    else process.env.WHATSAPP_SESSION_DIR = before;
    rmSync(directory, { recursive: true, force: true });
  }
});
