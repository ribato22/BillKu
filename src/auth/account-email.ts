import { Prisma } from '@prisma/client';

type AccountEmail = { id: string; email: string };

export function accountsWithEmail(db: Prisma.TransactionClient, email: string) {
  // The original SQLite schema allowed differently capitalized spellings of one address.
  return db.$queryRaw<AccountEmail[]>(
    Prisma.sql`SELECT id, email FROM users WHERE email = ${email.trim()} COLLATE NOCASE`,
  );
}

export async function accountForLogin(db: Prisma.TransactionClient, email: string) {
  const matches = await accountsWithEmail(db, email);
  return matches.length === 1 ? matches[0] : matches.find(account => account.email === email.trim());
}
