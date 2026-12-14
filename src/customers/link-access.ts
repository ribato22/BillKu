export const linkAccessSelect = { accessRevokedAt: true, accessExpiresAt: true } as const;

export type LinkAccess = {
  accessRevokedAt: Date | null;
  accessExpiresAt: Date | null;
};

export function hasLinkAccess(row: LinkAccess, now = new Date()) {
  return row.accessRevokedAt === null && (row.accessExpiresAt === null || row.accessExpiresAt > now);
}

export function activeLinkWhere(now = new Date()) {
  return { accessRevokedAt: null, OR: [{ accessExpiresAt: null }, { accessExpiresAt: { gt: now } }] };
}
