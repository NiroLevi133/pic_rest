import crypto from 'crypto';
import { prisma } from './prisma';
import { isOwnerPhone } from './owner';

/**
 * Personal API keys for agents (MCP at /api/mcp, and every REST route via
 * `Authorization: Bearer <key>`). The key is shown once; only its SHA-256 is stored.
 */

export const API_KEY_PREFIX = 'pr_';
const PREFIX_SHOWN = 10; // "pr_" + 7 chars, enough to recognise a key in the list
const TOUCH_EVERY_MS = 10 * 60_000;

export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = `${API_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  return { key, hash: hashApiKey(key), prefix: key.slice(0, PREFIX_SHOWN) };
}

/** Bearer token from an Authorization header, if it looks like one of our keys. */
export function bearerApiKey(header: string | null | undefined): string | null {
  const m = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return m && m[1].startsWith(API_KEY_PREFIX) ? m[1] : null;
}

export async function createApiKey(userId: string, name: string) {
  const { key, hash, prefix } = generateApiKey();
  const row = await prisma.apiKey.create({
    data: { userId, name: name.trim().slice(0, 80) || 'סוכן', keyHash: hash, prefix },
    select: { id: true, name: true, prefix: true, createdAt: true },
  });
  return { ...row, key };
}

// Short-lived per-instance cache: an agent makes many calls in a row and each
// DB round trip costs ~200ms. Revocation takes effect within the TTL.
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { userId: string | null; expires: number }>();
const lastTouched = new Map<string, number>();

/** Resolve a key to its user; null for unknown or revoked keys, or keys of anyone but the owner. */
export async function userIdFromApiKey(key: string): Promise<string | null> {
  const hash = hashApiKey(key);
  const hit = cache.get(hash);
  if (hit && hit.expires > Date.now()) return hit.userId;

  const row = await prisma.apiKey.findUnique({
    where: { keyHash: hash },
    select: { id: true, userId: true, revokedAt: true, user: { select: { phone: true } } },
  });
  // Keys work only for the account owner (OWNER_PHONE).
  const userId = row && !row.revokedAt && isOwnerPhone(row.user.phone) ? row.userId : null;
  cache.set(hash, { userId, expires: Date.now() + CACHE_TTL_MS });

  if (row && userId && (lastTouched.get(row.id) ?? 0) < Date.now() - TOUCH_EVERY_MS) {
    lastTouched.set(row.id, Date.now());
    prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  }
  return userId;
}

/** Drop cached lookups (after a revoke on this instance). */
export function forgetApiKeys(): void {
  cache.clear();
}
