import { NextRequest } from 'next/server';
import { ToolError } from './protocol';

/** Any App Router handler: (req) or (req, { params }). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteHandler = (req: NextRequest, ctx: any) => Promise<Response> | Response;

export interface RouteCall {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path of the real route, e.g. /api/quotes — used for req.nextUrl (share links, query params). */
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  params?: Record<string, string>;
}

/**
 * Call an existing API route handler in-process, as the agent's user: the
 * request carries the same Authorization header, so the route runs its own
 * auth, permission checks, validation and audit exactly as for the site.
 */
export async function callRoute<T = unknown>(handler: RouteHandler, call: RouteCall, origin: string, authorization: string): Promise<T> {
  const url = new URL(call.path, origin);
  for (const [k, v] of Object.entries(call.query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const headers = new Headers({ authorization });
  if (call.body !== undefined) headers.set('content-type', 'application/json');
  const req = new NextRequest(url, {
    method: call.method ?? 'GET',
    headers,
    body: call.body !== undefined ? JSON.stringify(call.body) : undefined,
  });

  const res = await handler(req, { params: call.params ?? {} });
  const json = await res.json().catch(() => null) as { success?: boolean; data?: T; error?: string; issues?: unknown; fields?: unknown } | null;
  if (!res.ok || !json || json.success === false) {
    const lines = Array.isArray(json?.issues) ? json.issues.map(String) : [];
    // Field-level validation errors ({ phone: 'מספר טלפון לא תקין' }) tell the agent what to fix.
    if (json?.fields && typeof json.fields === 'object') {
      for (const [k, v] of Object.entries(json.fields as Record<string, unknown>)) lines.push(`${k}: ${String(v)}`);
    }
    const issues = lines.length ? `\n${lines.join('\n')}` : '';
    const generic = !json?.error || json.error === 'Unauthorized' || json.error === 'Forbidden';
    const message = res.status === 403 && generic ? 'אין למשתמש של המפתח הרשאה לפעולה הזו (Forbidden)'
      : res.status === 401 && generic ? 'המפתח לא תקף (Unauthorized)'
      : json?.error ?? `HTTP ${res.status}`;
    throw new ToolError(`${message}${issues}`);
  }
  return (json.data ?? json) as T;
}
