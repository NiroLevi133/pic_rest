import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth';
import { bearerApiKey } from '@/lib/api-keys';
import { handleMcpBody } from '@/lib/mcp/protocol';
import { TOOLS } from '@/lib/mcp/tools';
import { publicBaseUrl } from '@/lib/quotes-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * MCP server for agents (Streamable HTTP, stateless, JSON responses).
 * Connect with: Authorization: Bearer <API key from Settings → Account>.
 */
export async function POST(req: NextRequest) {
  const authorization = req.headers.get('authorization') ?? '';
  // API keys only: a browser cookie must not drive the MCP endpoint.
  const user = bearerApiKey(authorization) ? await getSessionUser(withoutCookies(req)) : null;
  if (!user) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: send Authorization: Bearer <API key>. Create a key in Settings → Account.' } },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="pic-rest"' } },
    );
  }

  const ctx = { user, origin: publicBaseUrl(req), authorization };
  const result = await handleMcpBody(await req.text(), TOOLS, ctx);
  if (result === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
}

/** No server-initiated stream (stateless server). */
export function GET() {
  return new NextResponse('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}

export function DELETE() {
  return new NextResponse('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}

function withoutCookies(req: NextRequest): NextRequest {
  const headers = new Headers(req.headers);
  headers.delete('cookie');
  return new NextRequest(req.url, { headers });
}
