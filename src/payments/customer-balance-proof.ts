import { createHash } from 'node:crypto';

export function balanceProofNumber(id: string) {
  return 'SB-' + createHash('sha256').update(id).digest('hex').slice(0, 16).toUpperCase();
}
