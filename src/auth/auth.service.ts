import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from './session-token';
import { activeBusinesses, sessionFields, validateBusinessSession } from './business-session';
import { accountsWithEmail, accountForLogin } from './account-email';

const resetLifetimeMs = 15 * 60 * 1000;
const resetResendDelayMs = 60 * 1000;

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private emailService: EmailService,
  ) {}

  /**
   * Register a new user with a business
   */
  async register(email: string, password: string, businessName: string) {
    // Hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // Create user, business, and owner membership in transaction
    const user = await this.prisma.$transaction(async (tx) => {
      if ((await accountsWithEmail(tx, email)).length) throw new ConflictException('Email already registered');
      const newUser = await tx.user.create({
        data: {
          email: email.trim().toLowerCase(),
          passwordHash,
          business: {
            create: {
              name: businessName,
              defaultCurrencyCode: 'IDR',
            },
          },
        },
        include: {
          business: true,
        },
      });

      // Auto-create owner membership
      if (newUser.business) {
        await tx.businessMember.create({
          data: {
            businessId: newUser.business.id,
            userId: newUser.id,
            role: 'owner',
            acceptedAt: new Date(),
          },
        });
      }

      return newUser;
    });

    return this.startSession(user.id, user.business!.id, user.sessionVersion);
  }

  /**
   * Login with email and password
   */
  async login(email: string, password: string) {
    const account = await accountForLogin(this.prisma, email);
    const user = account && await this.prisma.user.findUnique({
      where: { id: account.id },
      select: { id: true, passwordHash: true, needsInvitePassword: true, sessionVersion: true },
    });

    if (!user || user.needsInvitePassword) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.startSession(user.id, undefined, user.sessionVersion);
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshToken(refreshToken: string) {
    try {
      const payload = this.jwtService.verify<JwtPayload>(refreshToken);

      const principal = await validateBusinessSession(this.prisma, payload, 'refresh');
      const accessToken = await this.jwtService.signAsync({
        sub: principal.userId, email: principal.email, businessId: principal.businessId, membershipId: principal.membershipId,
        type: 'access', sessionVersion: principal.sessionVersion,
      });

      return { accessToken };
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }

  /**
   * Get current user info
   */
  private async businessProfile(userId: string, businessId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId }, select: sessionFields,
    });
    if (!user) throw new UnauthorizedException();
    const businesses = activeBusinesses(user);
    const active = businessId ? businesses.find(item => item.business.id === businessId) : businesses[0];
    if (!active) throw new ForbiddenException('Anda belum memiliki akses ke usaha ini');
    return { user: { id: user.id, email: user.email }, business: active.business, role: active.role,
      memberships: businesses.map(item => ({ ...item.business, role: item.role })),
      sessionVersion: user.sessionVersion, membershipId: active.membershipId };
  }

  async getMe(userId: string, businessId: string) {
    const { membershipId, sessionVersion, ...profile } = await this.businessProfile(userId, businessId);
    return profile;
  }

  private async startSession(userId: string, businessId?: string, authenticatedVersion?: number) {
    const { membershipId, sessionVersion, ...profile } = await this.businessProfile(userId, businessId);
    if (authenticatedVersion !== undefined && sessionVersion !== authenticatedVersion) {
      throw new UnauthorizedException('Session no longer active');
    }
    const tokens = await this.generateTokens(userId, profile.user.email, profile.business.id, sessionVersion, membershipId);
    return { ...profile, ...tokens };
  }

  switchBusiness(userId: string, businessId: string, authenticatedVersion?: number) {
    return this.startSession(userId, businessId, authenticatedVersion);
  }

  async acceptInvite(token: string, email: string, password: string) {
    const inviteTokenHash = createHash('sha256').update(token).digest('hex');
    const invalid = () => new UnauthorizedException('Undangan, email, atau kata sandi tidak sesuai');
    const invite = await this.prisma.businessMember.findUnique({
      where: { inviteTokenHash }, select: { id: true, businessId: true, acceptedAt: true, inviteExpiresAt: true,
        user: { select: { id: true, email: true, passwordHash: true, needsInvitePassword: true, sessionVersion: true } } },
    });
    if (!invite || invite.acceptedAt || !invite.inviteExpiresAt || invite.inviteExpiresAt <= new Date() ||
        invite.user.email.toLowerCase() !== email.trim().toLowerCase()) throw invalid();
    const user = invite.user;
    const firstPasswordHash = user.needsInvitePassword ? await bcrypt.hash(password, 12) : null;
    if (!firstPasswordHash && !await bcrypt.compare(password, user.passwordHash)) throw invalid();
    await this.prisma.$transaction(async tx => {
      const consumed = await tx.businessMember.updateMany({
        where: { id: invite.id, inviteTokenHash, acceptedAt: null, inviteExpiresAt: { gt: new Date() },
          user: { passwordHash: user.passwordHash, sessionVersion: user.sessionVersion, needsInvitePassword: user.needsInvitePassword } },
        data: { acceptedAt: new Date(), inviteTokenHash: null, inviteExpiresAt: null },
      });
      if (consumed.count !== 1) throw invalid();
      if (firstPasswordHash) {
        await tx.user.update({ where: { id: user.id }, data: { passwordHash: firstPasswordHash,
          needsInvitePassword: false, passwordResetTokenHash: null, passwordResetExpiresAt: null, sessionVersion: { increment: 1 } } });
      }
    });
    return this.startSession(user.id, invite.businessId, user.sessionVersion + (firstPasswordHash ? 1 : 0));
  }

  passwordRecoveryAvailable(): boolean {
    return this.emailService.isPasswordRecoveryConfigured();
  }

  async forgotPassword(email: string) {
    if (!this.passwordRecoveryAvailable()) {
      throw new ServiceUnavailableException({
        code: 'RECOVERY_UNAVAILABLE',
        message: 'Email recovery is unavailable on this installation.',
      });
    }
    const account = await accountForLogin(this.prisma, email);
    const acknowledgement = { message: 'If the email is registered, a reset link has been requested' };
    if (!account) return acknowledgement;
    const token = randomBytes(32).toString('hex');
    const passwordResetTokenHash = createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + resetLifetimeMs);
    const issued = await this.prisma.user.updateMany({
      where: {
        id: account.id,
        OR: [
          { passwordResetExpiresAt: null },
          { passwordResetExpiresAt: { lte: new Date(expiresAt.getTime() - resetResendDelayMs) } },
        ],
      },
      data: { passwordResetTokenHash, passwordResetExpiresAt: expiresAt },
    });
    if (issued.count) {
      // SMTP handles its own delivery errors. Keep mail latency out of the public response.
      void this.emailService.sendPasswordResetEmail(account.email, token);
    }
    return acknowledgement;
  }

  /**
   * Reset password using token
   */
  async resetPassword(token: string, newPassword: string) {
    const passwordResetTokenHash = createHash('sha256').update(token).digest('hex');
    const pending = await this.prisma.user.findUnique({
      where: { passwordResetTokenHash },
      select: { passwordResetExpiresAt: true },
    });
    if (!pending?.passwordResetExpiresAt || pending.passwordResetExpiresAt <= new Date()) {
      throw new UnauthorizedException('Invalid or expired reset token');
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const changed = await this.prisma.user.updateMany({
      where: { passwordResetTokenHash, passwordResetExpiresAt: { gt: new Date() } },
      data: {
        passwordHash, needsInvitePassword: false, passwordResetTokenHash: null, passwordResetExpiresAt: null,
        sessionVersion: { increment: 1 },
      },
    });
    if (!changed.count) throw new UnauthorizedException('Invalid or expired reset token');
    return { message: 'Password has been reset successfully' };
  }

  /**
   * Change password (authenticated user)
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const isValid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    const changed = await this.prisma.user.updateMany({
      where: { id: userId, passwordHash: user.passwordHash },
      data: {
        passwordHash, passwordResetTokenHash: null, passwordResetExpiresAt: null,
        sessionVersion: { increment: 1 },
      },
    });
    if (!changed.count) throw new UnauthorizedException('Password was changed. Sign in again.');

    return { message: 'Password changed successfully' };
  }

  /**
   * Generate access and refresh tokens
   */
  private async generateTokens(
    userId: string,
    email: string,
    businessId: string,
    sessionVersion: number,
    membershipId?: string,
  ): Promise<AuthTokens> {
    const payload: JwtPayload = {
      sub: userId,
      email,
      businessId,
      sessionVersion,
      membershipId,
    };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync({ ...payload, type: 'access' }),
      this.jwtService.signAsync({ ...payload, type: 'refresh' }, {
        expiresIn: 604800, // 7 days in seconds
      }),
    ]);

    return { accessToken, refreshToken };
  }
}
