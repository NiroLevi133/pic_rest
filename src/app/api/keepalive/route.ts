import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/**
 * Keep-alive ping: runs a trivial query so the Supabase free-tier project is never
 * considered idle (it pauses after ~7 days without activity). Called every 8 hours
 * by .github/workflows/supabase-keepalive.yml.
 */
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({ ok: true, at: new Date().toISOString() }, { headers });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers });
  }
}
