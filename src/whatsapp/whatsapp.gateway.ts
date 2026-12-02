import { SubscribeMessage, WebSocketGateway, WebSocketServer, OnGatewayInit } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Namespace, Socket } from 'socket.io';
import { JwtStrategy } from '../auth/jwt.strategy';
import { JwtPayload } from '../auth/session-token';
import { BaileysAdapter } from './adapters/baileys.adapter';

@WebSocketGateway({ namespace: '/whatsapp' })
export class WhatsAppGateway implements OnGatewayInit {
  @WebSocketServer()
  server: Namespace;

  constructor(
    private readonly adapter: BaileysAdapter,
    private readonly jwt: JwtService,
    private readonly sessions: JwtStrategy,
  ) {}

  afterInit() {
    this.server.use(async (client, next) => {
      if (await this.businessFor(client)) next();
      else next(new Error('Unauthorized'));
    });
    this.adapter.on('qr', ({ businessId, qr }) => void this.publish(businessId, 'whatsapp:qr', { qr }));
    this.adapter.on(
      'connected',
      ({ businessId, phoneNumber }) => void this.publish(businessId, 'whatsapp:connected', { phoneNumber }),
    );
  }

  private async businessFor(client: Socket): Promise<string | null> {
    try {
      const token = client.handshake.auth?.token;
      if (typeof token !== 'string') return null;
      const payload = this.jwt.verify<JwtPayload>(token);
      const session = await this.sessions.validate(payload);
      return session.role === 'owner' ? session.businessId : null;
    } catch {
      return null;
    }
  }

  private async publish(businessId: string, event: string, message: object) {
    const subscribers = this.server.adapter.rooms.get('business:' + businessId) ?? [];
    for (const id of subscribers) {
      const client = this.server.sockets.get(id);
      if (!client) continue;
      if ((await this.businessFor(client)) === businessId) client.emit(event, message);
      else client.disconnect();
    }
  }

  @SubscribeMessage('subscribe')
  async handleSubscribe(client: Socket, payload: { businessId?: string }) {
    const businessId = await this.businessFor(client);
    if (!businessId || payload?.businessId !== businessId) return;
    await client.join('business:' + businessId);
    client.emit('whatsapp:status', {
      isConnected: this.adapter.isConnected(businessId),
      phoneNumber: this.adapter.getPhoneNumber(businessId),
      qr: this.adapter.getQRCode(businessId),
    });
  }

  @SubscribeMessage('unsubscribe')
  async handleUnsubscribe(client: Socket) {
    const businessId = await this.businessFor(client);
    if (businessId) await client.leave('business:' + businessId);
  }
}
