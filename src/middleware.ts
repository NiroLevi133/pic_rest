import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE } from '@/lib/constants';
import { verifySessionToken } from '@/lib/session';

const PUBLIC_PATHS = ['/login', '/api/auth/login', '/api/generate-callback', '/api/images/', '/api/dish-images/', '/d/',
  // Public photo store (src/shop) and its API
  '/shop', '/api/shop/',
  // Keep-alive ping from GitHub Actions (SELECT 1, no data) — must work without a session
  '/api/keepalive',
  // MCP for agents — authenticates with an API key and answers 401 itself
  '/api/mcp'];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Allow static files
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon')
  ) {
    return NextResponse.next();
  }

  // Agents send a personal API key; the route checks it (this Edge middleware has no DB).
  if (pathname.startsWith('/api/') && /^Bearer\s+pr_/i.test(req.headers.get('authorization') ?? '')) {
    return NextResponse.next();
  }

  const userId = await verifySessionToken(req.cookies.get(SESSION_COOKIE)?.value);

  // Redirect logged-in users away from login page
  if (userId && (pathname === '/login' || pathname === '/')) {
    return NextResponse.redirect(new URL('/dashboard', req.url));
  }

  // Redirect unauthenticated users to login
  if (!userId && !PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.redirect(new URL('/login', req.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
