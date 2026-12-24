import dns from 'dns/promises';
import net from 'net';
import sharp from 'sharp';
import { ToolError } from './protocol';

const MAX_BYTES = 10 * 1024 * 1024;

function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

/** Fetch an image an agent pointed us to: public https only, image/*, ≤10MB, no redirects. */
async function fetchPublicImage(raw: string): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError('כתובת התמונה לא תקינה');
  }
  if (url.protocol !== 'https:') throw new ToolError('אפשר לצרף תמונה רק מכתובת https');
  const addresses = await dns.lookup(url.hostname, { all: true }).catch(() => []);
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new ToolError('לא ניתן להוריד את התמונה מהכתובת הזו');
  }
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok) throw new ToolError(`הורדת התמונה נכשלה${res ? ` (HTTP ${res.status})` : ''}`);
  if (!(res.headers.get('content-type') ?? '').startsWith('image/')) throw new ToolError('הכתובת לא מחזירה תמונה');
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new ToolError('התמונה גדולה מ-10MB');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new ToolError('התמונה גדולה מ-10MB');
  return buf;
}

function decodeDataUrl(value: string): Buffer {
  const m = value.match(/^data:image\/[\w.+-]+;base64,([\s\S]+)$/);
  if (!m) throw new ToolError('data URL לא תקין — צריך data:image/...;base64,...');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_BYTES) throw new ToolError('התמונה גדולה מ-10MB');
  return buf;
}

async function toJpegDataUrl(buf: Buffer, maxWidth: number, quality: number): Promise<string> {
  try {
    const out = await sharp(buf).rotate().resize({ width: maxWidth, height: maxWidth, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true }).toBuffer();
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch {
    throw new ToolError('הקובץ אינו תמונה שאפשר לקרוא');
  }
}

/**
 * An agent-supplied reference image (https URL or data URL) → a JPEG data URL
 * the generation pipeline accepts, like the studio's client-side compression.
 */
export async function referenceFromAgent(value: string): Promise<string> {
  const buf = value.startsWith('data:') ? decodeDataUrl(value) : await fetchPublicImage(value);
  return toJpegDataUrl(buf, 2048, 90);
}

/** A stored image value (our CDN URL or legacy base64) → buffer. Trusted source. */
export async function storedImageBuffer(value: string): Promise<Buffer> {
  if (value.startsWith('data:')) return decodeDataUrl(value);
  const res = await fetch(value, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new ToolError(`טעינת התמונה נכשלה (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

/** A stored image as a JPEG data URL (for use as a generation reference). */
export async function storedImageAsReference(value: string): Promise<string> {
  return toJpegDataUrl(await storedImageBuffer(value), 2048, 90);
}

/** A stored image, shrunk for returning to an agent as MCP image content. */
export async function storedImageForAgent(value: string, maxWidth: number): Promise<{ data: string; mimeType: string }> {
  const dataUrl = await toJpegDataUrl(await storedImageBuffer(value), maxWidth, 82);
  return { data: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg' };
}
