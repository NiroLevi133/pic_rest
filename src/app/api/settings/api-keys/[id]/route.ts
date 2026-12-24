import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getSessionUser, isApiKeyRequest, isOwnerPhone } from '@/lib/auth';
import { forgetApiKeys } from '@/lib/api-keys';
import { logAudit } from '@/lib/audit';

/** DELETE /api/settings/api-keys/[id] — revoke one of the current user's keys. */
export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  const user = isApiKeyRequest(req) ? null : await getSessionUser(req);
  if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  if (!isOwnerPhone(user.phone)) return NextResponse.json({ success: false, error: 'חיבור סוכנים זמין רק לבעל החשבון' }, { status: 403 });

  const { count } = await prisma.apiKey.updateMany({
    where: { id: params.id, userId: user.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (!count) return NextResponse.json({ success: false, error: 'המפתח לא נמצא' }, { status: 404 });
  forgetApiKeys();
  await logAudit({ userId: user.id, action: 'apikey.revoked', entityType: 'apiKey', entityId: params.id, summary: 'מפתח API בוטל' });
  return NextResponse.json({ success: true });
}
