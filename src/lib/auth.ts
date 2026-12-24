import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from './prisma';
import { verifySessionToken } from './session';
import { bearerApiKey, userIdFromApiKey } from './api-keys';
export { isOwnerPhone } from './owner';

import { SESSION_COOKIE } from './constants';
export { SESSION_COOKIE };

export type UserRole = 'OWNER' | 'MEMBER' | 'STUDIO_ONLY';

/** Roles with access to the business modules (customers, quotes, receipts, dashboard). */
export const BUSINESS_ROLES: UserRole[] = ['OWNER', 'MEMBER'];

export interface SessionUser {
  id: string;
  phone: string;
  role: UserRole;
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '');
}

/** Get userId from the signed session cookie (server components). */
export async function getUserId(): Promise<string | null> {
  const cookieStore = await cookies();
  return verifySessionToken(cookieStore.get(SESSION_COOKIE)?.value);
}

/**
 * Get userId of a request (API routes): the signed session cookie, or else a
 * personal API key sent as `Authorization: Bearer pr_…` (agents / MCP).
 */
export async function getUserIdFromRequest(req: NextRequest): Promise<string | null> {
  const fromCookie = await verifySessionToken(req.cookies.get(SESSION_COOKIE)?.value);
  if (fromCookie) return fromCookie;
  const key = bearerApiKey(req.headers.get('authorization'));
  return key ? userIdFromApiKey(key) : null;
}

/** True when the request is authenticated by an API key rather than a browser session. */
export function isApiKeyRequest(req: NextRequest): boolean {
  return !req.cookies.get(SESSION_COOKIE)?.value && bearerApiKey(req.headers.get('authorization')) !== null;
}

// Short-lived per-instance cache: every API call needs the user's role, and each
// DB round trip costs ~200ms. Role changes call forgetSessionUser().
const USER_CACHE_TTL_MS = 60_000;
const userCache = new Map<string, { user: SessionUser | null; expires: number }>();

async function loadSessionUser(userId: string): Promise<SessionUser | null> {
  const hit = userCache.get(userId);
  if (hit && hit.expires > Date.now()) return hit.user;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, phone: true, role: true } });
  const user = row ? { ...row, role: row.role as UserRole } : null;
  userCache.set(userId, { user, expires: Date.now() + USER_CACHE_TTL_MS });
  return user;
}

/** Drop a cached user after their role/permissions change. */
export function forgetSessionUser(userId: string): void {
  userCache.delete(userId);
}

export async function getSessionUser(req: NextRequest): Promise<SessionUser | null> {
  const userId = await getUserIdFromRequest(req);
  if (!userId) return null;
  return loadSessionUser(userId);
}

/**
 * Resolve the session user and check their role.
 * Returns either the user or a ready-to-return error response.
 */
export async function requireRole(
  req: NextRequest,
  roles: UserRole[],
): Promise<{ user: SessionUser; error?: undefined } | { user?: undefined; error: NextResponse }> {
  const user = await getSessionUser(req);
  if (!user) return { error: NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 }) };
  if (!roles.includes(user.role)) return { error: NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 }) };
  return { user };
}

/** Find or create user by phone number. The configured OWNER_PHONE is always promoted to OWNER. */
export async function findOrCreateUser(phone: string): Promise<{ id: string; phone: string; role: string }> {
  const normalized = normalizePhone(phone);
  const ownerPhone = normalizePhone(process.env.OWNER_PHONE ?? '');
  const isOwner = ownerPhone !== '' && normalized === ownerPhone;
  const user = await prisma.user.upsert({
    where: { phone: normalized },
    update: isOwner ? { role: 'OWNER' } : {},
    create: { phone: normalized, role: isOwner ? 'OWNER' : 'STUDIO_ONLY' },
  });
  forgetSessionUser(user.id);
  return user;
}

/** Session user for server components (print pages). Null when logged out or not in `roles`. */
export async function getPageUser(roles: UserRole[] = BUSINESS_ROLES): Promise<SessionUser | null> {
  const userId = await getUserId();
  if (!userId) return null;
  const user = await loadSessionUser(userId);
  return user && roles.includes(user.role) ? user : null;
}
