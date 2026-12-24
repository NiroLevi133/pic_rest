import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getSessionUser, isApiKeyRequest, isOwnerPhone } from '@/lib/auth';
import { createApiKey } from '@/lib/api-keys';
import { logAudit } from '@/lib/audit';

const MAX_ACTIVE_KEYS = 20;

/**
 * Keys are managed from the browser session only (a key can't mint or list keys),
 * and only by the account owner — the user whose phone is OWNER_PHONE.
 */
async function sessionUser(req: NextRequest) {
  if (isApiKeyRequest(req)) return { user: null, error: NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 }) };
  const user = await getSessionUser(req);
  if (!user) return { user: null, error: NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 }) };
  if (!isOwnerPhone(user.phone)) return { user: null, error: NextResponse.json({ success: false, error: 'חיבור סוכנים זמין רק לבעל החשבון' }, { status: 403 }) };
  return { user, error: null };
}

/** GET /api/settings/api-keys — the current user's keys (never the key itself). */
export async function GET(req: NextRequest) {
  const { user, error } = await sessionUser(req);
  if (!user) return error;
  const keys = await prisma.apiKey.findMany({
    where: { userId: user.id, revokedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true, name: true, prefix: true, createdAt: true, lastUsedAt: true },
  });
  return NextResponse.json({ success: true, data: keys });
}

/** POST /api/settings/api-keys { name } — returns the key once. */
export async function POST(req: NextRequest) {
  const { user, error } = await sessionUser(req);
  if (!user) return error;
  const { name } = await req.json().catch(() => ({})) as { name?: string };

  const active = await prisma.apiKey.count({ where: { userId: user.id, revokedAt: null } });
  if (active >= MAX_ACTIVE_KEYS) {
    return NextResponse.json({ success: false, error: `אפשר להחזיק עד ${MAX_ACTIVE_KEYS} מפתחות פעילים. בטל מפתח ישן קודם.` }, { status: 400 });
  }

  const created = await createApiKey(user.id, typeof name === 'string' ? name : '');
  await logAudit({ userId: user.id, action: 'apikey.created', entityType: 'apiKey', entityId: created.id, summary: `נוצר מפתח API "${created.name}"` });
  return NextResponse.json({ success: true, data: created }, { status: 201 });
}
