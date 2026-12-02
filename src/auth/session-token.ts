const developmentSecret = 'dev-secret-change-in-production';

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET || developmentSecret;
  const placeholders = ['', developmentSecret, 'billku-super-secret-key-change-in-production',
    'change-this-to-a-secure-random-string'];
  if (process.env.NODE_ENV === 'production' && placeholders.includes(secret.trim())) {
    throw new Error('Configure a private JWT_SECRET before starting BillKu in production');
  }
  return secret;
}

export interface JwtPayload {
  sub: string;
  email: string;
  businessId: string;
  membershipId?: string;
  type?: 'access' | 'refresh';
  sessionVersion?: number;
  iat?: number;
  exp?: number;
}

export function isCurrentSession(
  payload: JwtPayload, type: 'access' | 'refresh', businessId: string, sessionVersion: number,
): boolean {
  if (payload.businessId !== businessId) return false;
  if (payload.type !== undefined) {
    return payload.type === type && payload.sessionVersion === sessionVersion;
  }
  // v1.1.1 sessions identified the token's purpose only by its original lifetime.
  const lifetime = type === 'access' ? 900 : 604800;
  return sessionVersion === 0 && payload.sessionVersion === undefined &&
    typeof payload.iat === 'number' && payload.exp === payload.iat + lifetime;
}
