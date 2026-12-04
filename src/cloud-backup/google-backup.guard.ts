import { CanActivate, ExecutionContext, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { OAuth2Client } from 'google-auth-library';
import type { Request } from 'express';

@Injectable()
export class GoogleBackupGuard implements CanActivate {
  private readonly identity = new OAuth2Client();

  async canActivate(context: ExecutionContext) {
    const audience = process.env.BILLKU_CLOUD_BACKUP_AUDIENCE;
    const subject = process.env.BILLKU_CLOUD_BACKUP_SUBJECT;
    if (!audience || !subject || !process.env.BILLKU_CLOUD_BACKUP_CERT) throw new NotFoundException();
    const authorization = context.switchToHttp().getRequest<Request>().get('authorization');
    const bearer = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization || '');
    if (!bearer || bearer[1].length > 8192) throw new UnauthorizedException();
    try {
      const ticket = await this.identity.verifyIdToken({ idToken: bearer[1], audience });
      const payload = ticket.getPayload();
      if (payload?.sub === subject && payload.aud === audience && payload.exp > Date.now() / 1000 &&
          ['https://accounts.google.com', 'accounts.google.com'].includes(payload.iss)) return true;
    } catch {
      // Verification errors may contain the supplied token. Return a uniform, unauthenticated response.
    }
    throw new UnauthorizedException();
  }
}
