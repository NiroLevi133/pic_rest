import sharp from 'sharp';
import { randomBytes } from 'crypto';
import { resizeForGallery } from './image-resize';

/**
 * Supabase Storage helper.
 *
 * Images are uploaded to a public bucket and served directly from Supabase's
 * CDN, instead of being stored as base64 blobs inside Postgres. This removes
 * the database + serverless function from the image-serving hot path.
 *
 * If the Supabase env vars are missing the helpers fall back to returning a
 * base64 data URL, so the app keeps working before storage is configured.
 */

const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET = process.env.SUPABASE_BUCKET || 'dish-images';

/** Max width (px) for stored images */
const MAX_WIDTH = 1024;
/** JPEG quality */
const QUALITY = 80;

export function isStorageConfigured(): boolean {
  return Boolean(SUPABASE_URL && SERVICE_KEY);
}

/** True if the value is an already-hosted http(s) URL (not a base64 data URL). */
export function isHttpUrl(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^https?:\/\//.test(value);
}

/** True if the value is a URL served from our Supabase Storage bucket. */
export function isStorageUrl(value: string | null | undefined): boolean {
  return Boolean(value && SUPABASE_URL && value.startsWith(`${SUPABASE_URL}/storage`));
}

/** Decode a data URL or fetch a remote URL into a raw buffer. */
async function toRawBuffer(input: string): Promise<Buffer> {
  if (input.startsWith('data:')) {
    const comma = input.indexOf(',');
    return Buffer.from(input.slice(comma + 1), 'base64');
  }
  const res = await fetch(input, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`fetch image failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Resize/compress to a web-friendly JPEG buffer. */
async function toJpegBuffer(input: string): Promise<Buffer> {
  const raw = await toRawBuffer(input);
  return sharp(raw)
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .jpeg({ quality: QUALITY, progressive: true, mozjpeg: true })
    .toBuffer();
}

/** Create the public bucket (first upload to a fresh Supabase project). Ignores "already exists". */
async function ensureBucket(): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true }),
  });
  if (!res.ok && res.status !== 409) {
    const text = await res.text();
    if (!/already exists|Duplicate/i.test(text)) throw new Error(`storage bucket create failed ${res.status}: ${text}`);
  }
}

/** Upload a buffer to the storage bucket and return its public URL. */
async function uploadBuffer(buffer: Buffer, prefix: string, contentType = 'image/jpeg', ext = 'jpg'): Promise<string> {
  const path = `${prefix}/${Date.now()}-${randomBytes(8).toString('hex')}.${ext}`;
  const put = () => fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'x-upsert': 'true',
    },
    body: new Uint8Array(buffer),
  });
  let res = await put();
  if (!res.ok) {
    const text = await res.text();
    if (!/Bucket not found|NoSuchBucket/i.test(text)) throw new Error(`storage upload failed ${res.status}: ${text}`);
    await ensureBucket();
    res = await put();
    if (!res.ok) throw new Error(`storage upload failed ${res.status}: ${await res.text()}`);
  }
  return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`;
}

/** Upload a video buffer (mp4) to storage and return its public URL. */
export async function uploadVideo(buffer: Buffer, prefix = 'spin360'): Promise<string | null> {
  if (!isStorageConfigured()) return null;
  return uploadBuffer(buffer, prefix, 'video/mp4', 'mp4');
}

/**
 * Upload an existing base64 data URL to storage **without** re-processing it
 * through sharp. Used by the migration: the bytes are already sized, so we
 * just move them as-is, which keeps each request fast and timeout-safe.
 * Returns null if storage is unconfigured or the input isn't a data URL.
 */
export async function uploadDataUrlAsIs(dataUrl: string, prefix = 'dishes'): Promise<string | null> {
  if (!isStorageConfigured() || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  const mime = dataUrl.slice(5, comma).split(';')[0] || 'image/jpeg';
  const ext = (mime.split('/')[1] || 'jpg').replace('+xml', '').replace('jpeg', 'jpg');
  const buffer = Buffer.from(dataUrl.slice(comma + 1), 'base64');
  return uploadBuffer(buffer, prefix, mime, ext);
}

/**
 * Persist a generated image. Accepts a base64 data URL or a remote URL.
 * Returns a public CDN URL when storage is configured, otherwise a compressed
 * base64 data URL (legacy fallback) so the app keeps working.
 */
export async function persistImage(input: string, prefix = 'dishes'): Promise<string> {
  // Already hosted on our bucket — nothing to do.
  if (isStorageUrl(input)) return input;

  // This sits in the image-generation hot path, so it must never throw:
  // a storage hiccup should degrade to the previous base64 behaviour, never
  // lose a generated image.
  if (isStorageConfigured()) {
    try {
      const buffer = await toJpegBuffer(input);
      return await uploadBuffer(buffer, prefix);
    } catch (err) {
      console.error('[storage] upload failed, falling back to base64:', err);
    }
  }

  try {
    return await resizeForGallery(input);
  } catch {
    return input; // last resort: store as-is
  }
}
