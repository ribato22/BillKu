import { Injectable, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ROLES_KEY } from '../../roles/decorators/roles.decorator';
import { UserRole } from '@prisma/client';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private reflector: Reflector) {
    super();
  }

  async canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    if (!await super.canActivate(context)) return false;
    // JwtStrategy resolves ownership or active membership for this request.
    const role = context.switchToHttp().getRequest().user?.role as UserRole | undefined;
    if (role === 'owner') return true;
    const allowed = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [context.getHandler(), context.getClass()]);
    if (role && allowed?.includes(role)) return true;
    throw new ForbiddenException('Peran Anda tidak memiliki akses ke tindakan ini.');
  }
}
