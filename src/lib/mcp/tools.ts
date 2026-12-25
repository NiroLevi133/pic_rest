import { prisma } from '@/lib/prisma';
import type { SessionUser } from '@/lib/auth';
import { mediaScope } from '@/lib/media-scope';
import { STYLE_PRESETS, getPreset } from '@/lib/style-presets';
import { QUOTE_STATUSES } from '@/lib/quotes';
import { GET as customersGET, POST as customersPOST } from '@/app/api/customers/route';
import { GET as customerGET, PATCH as customerPATCH } from '@/app/api/customers/[id]/route';
import { CUSTOMER_STATUSES } from '@/lib/customers';
import { GET as receiptsGET, POST as receiptsPOST } from '@/app/api/receipts/route';
import { GET as receiptGET } from '@/app/api/receipts/[id]/route';
import { POST as receiptCancelPOST } from '@/app/api/receipts/[id]/cancel/route';
import { POST as receiptSharePOST } from '@/app/api/receipts/[id]/share/route';
import {
  PAYMENT_METHODS, MAX_PAYMENT_LINES, isoDate, receiptTotal, validateReceiptDraft,
  type PaymentMethod, type ReceiptDraft,
} from '@/lib/receipt-rules';

import { GET as quotesGET, POST as quotesPOST } from '@/app/api/quotes/route';
import { GET as quoteGET, PATCH as quotePATCH } from '@/app/api/quotes/[id]/route';
import { POST as quoteStatusPOST } from '@/app/api/quotes/[id]/status/route';
import { POST as quoteSharePOST } from '@/app/api/quotes/[id]/share/route';
import { POST as quoteDesignPOST } from '@/app/api/quotes/[id]/design/route';
import { GET as galleryGET } from '@/app/api/gallery/route';
import { POST as generatePOST } from '@/app/api/studio/generate/route';
import { GET as jobGET } from '@/app/api/studio/jobs/[id]/route';
import { GET as dashboardGET } from '@/app/api/dashboard/route';
import { callRoute, type RouteCall } from './call-route';
import { textResult, ToolError, type JsonSchema, type ToolDef, type ToolResult } from './protocol';
import { referenceFromAgent, storedImageAsReference, storedImageForAgent } from './images';

const CUSTOMER_FIELDS = ['name', 'phone', 'email', 'taxId', 'address', 'notes', 'status'] as const;

/** Build the receipt draft from agent input; payer fields default to the customer card. */
export function receiptDraftFromArgs(args: Record<string, unknown>, customer: Record<string, unknown>): ReceiptDraft {
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const p = (args.payer && typeof args.payer === 'object' ? args.payer : {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof p[k] === 'string' ? s(p[k]) : s(customer[k]));
  const today = isoDate(new Date());
  const payments = (Array.isArray(args.payments) ? args.payments : []).map((raw) => {
    const x = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      method: s(x.method) as PaymentMethod,
      amount: typeof x.amount === 'number' ? x.amount : Number(x.amount),
      receivedAt: s(x.receivedAt) || today,
      reference: s(x.reference),
    };
  });
  return {
    customerId: s(args.customerId),
    quoteId: s(args.quoteId) || null,
    payer: {
      name: pick('name'), taxId: pick('taxId'), address: pick('address'),
      addressExempt: p.addressExempt === true, phone: pick('phone'), email: pick('email'),
    },
    description: s(args.description),
    payments,
    notes: s(args.notes),
  };
}

export interface McpContext {
  user: SessionUser;
  origin: string;
  authorization: string;
}

type Tool = ToolDef<McpContext>;

const MAX_BATCH = 10;
const MAX_JOBS_PER_POLL = 20;

// ─── helpers ────────────────────────────────────────────────────────────────

function call<T>(ctx: McpContext, handler: Parameters<typeof callRoute>[0], c: RouteCall) {
  return callRoute<T>(handler, c, ctx.origin, ctx.authorization);
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function requireStr(args: Record<string, unknown>, key: string): string {
  const v = str(args[key]);
  if (!v) throw new ToolError(`חסר הפרמטר ${key}`);
  return v;
}

const mediaUrl = (ctx: McpContext, id: string) => `${ctx.origin}/api/media/${id}`;

/** Presets an agent can use directly (no structured form / style-reference upload). */
const AGENT_STYLES = STYLE_PRESETS.filter((p) => !p.isCustom && !p.isQuoteForm && !p.comingSoon);

function checkStyle(styleKey: string | undefined) {
  if (styleKey && !AGENT_STYLES.some((p) => p.key === styleKey)) {
    throw new ToolError(`סגנון לא מוכר: ${styleKey}. השתמש ב-list_styles כדי לראות את הסגנונות.`);
  }
}

/** Resolve the reference image of one generation: a gallery image, or an https / data URL. */
async function resolveReference(ctx: McpContext, imageId?: string, imageUrl?: string) {
  if (imageId) {
    const asset = await prisma.mediaAsset.findFirst({
      where: { AND: [mediaScope(ctx.user), { id: imageId, deletedAt: null, kind: 'image' }] },
      select: { id: true, url: true },
    });
    if (!asset) throw new ToolError(`התמונה ${imageId} לא נמצאה בגלריה`);
    return { referenceImage: await storedImageAsReference(asset.url), parentAssetId: asset.id };
  }
  if (imageUrl) return { referenceImage: await referenceFromAgent(imageUrl) };
  return null;
}

const statusLabel: Record<string, string> = { PENDING: 'ממתין', GENERATING: 'בייצור', DONE: 'מוכן', ERROR: 'נכשל' };

async function jobStatus(ctx: McpContext, jobId: string) {
  try {
    const job = await call<{ id: string; status: string; errorMessage: string | null; mediaAssetId: string | null }>(
      ctx, jobGET, { path: `/api/studio/jobs/${jobId}`, params: { id: jobId } },
    );
    return {
      jobId: job.id,
      status: job.status === 'ERROR' ? 'FAILED' : job.status,
      statusLabel: statusLabel[job.status] ?? job.status,
      error: job.errorMessage ?? undefined,
      imageId: job.mediaAssetId ?? undefined,
      imageUrl: job.mediaAssetId ? mediaUrl(ctx, job.mediaAssetId) : undefined,
    };
  } catch (err) {
    return { jobId, status: 'NOT_FOUND', error: err instanceof Error ? err.message : 'לא נמצא' };
  }
}

// ─── schemas ────────────────────────────────────────────────────────────────

const AGOROT = 'integer agorot (₪1 = 100)';

const quoteChangesSchema: JsonSchema = {
  type: 'object',
  description: `Fields to change on the draft. Only the fields you pass change. Money is ${AGOROT}. Arrays (items, tiers, niroFeatures) replace the whole list.`,
  properties: {
    customerId: { type: 'string' },
    title: { type: 'string' },
    serviceType: { type: 'string', description: 'סוג השירות / האירוע' },
    clientRole: { type: 'string' },
    eventDate: { type: 'string', description: 'yyyy-mm-dd, or "" for none' },
    location: { type: 'string' },
    guestCount: { type: ['integer', 'null'] },
    priceMode: { type: 'string', enum: ['TOTAL', 'PER_PERSON', 'ITEMS'], description: 'TOTAL = packagePrice; PER_PERSON = tiers × guestCount; ITEMS = sum of items' },
    packagePrice: { type: 'integer', description: AGOROT },
    tiers: {
      type: 'array',
      description: 'Per-person price tiers by guest count (PER_PERSON)',
      items: { type: 'object', properties: { min: { type: ['integer', 'null'] }, max: { type: ['integer', 'null'] }, price: { type: 'integer', description: `per person, ${AGOROT}` } }, required: ['price'] },
    },
    items: {
      type: 'array',
      description: 'Line items (ITEMS)',
      items: { type: 'object', properties: { description: { type: 'string' }, quantity: { type: 'number' }, unitPrice: { type: 'integer', description: AGOROT } }, required: ['description', 'unitPrice'] },
    },
    discountType: { type: 'string', enum: ['AMOUNT', 'PERCENT'] },
    discountValue: { type: 'integer', description: `AMOUNT: ${AGOROT}. PERCENT: basis points (1000 = 10%)` },
    pricesIncludeVat: { type: 'boolean' },
    extraHourPrice: { type: ['integer', 'null'], description: AGOROT },
    depositAmount: { type: ['integer', 'null'], description: AGOROT },
    paymentTerms: { type: 'string' },
    validUntil: { type: 'string', description: 'yyyy-mm-dd, or ""' },
    clientNotes: { type: 'string', description: 'Shown to the customer' },
    internalNotes: { type: 'string', description: 'Internal only' },
    niroFeatures: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string' } }, required: ['title'] } },
    gift: { type: 'string' },
  },
  additionalProperties: false,
};

const referenceProps = {
  referenceImageId: { type: 'string', description: 'Gallery image id (from list_images) to use as the source photo. The result is saved as a variation of it.' },
  referenceImageUrl: { type: 'string', description: 'Source photo as a public https URL or a data:image/...;base64 URL (max 10MB).' },
};

// ─── tools ──────────────────────────────────────────────────────────────────

export const TOOLS: Tool[] = [
  // Quotes
  {
    name: 'search_customers',
    title: 'חיפוש לקוחות',
    description: 'Search customers by name, email, phone or tax id. Use it to get the customerId needed for create_quote. Business users only.',
    inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'Search text; empty lists recent customers' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } } },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => textResult(await call(ctx, customersGET, {
      path: '/api/customers', query: { q: str(args.q), limit: Math.min(Number(args.limit) || 20, 100) },
    })),
  },
  {
    name: 'create_customer',
    title: 'הוספת לקוח',
    description: 'Add a new customer. Run search_customers first so you don\'t create a duplicate. Returns the customer; its id is the customerId for create_quote. Phone: Israeli or international digits; taxId: 5–9 digits. Business users only.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Customer / business name (required)' },
        phone: { type: 'string' },
        email: { type: 'string' },
        taxId: { type: 'string', description: 'ח.פ / ע.מ / ת.ז' },
        address: { type: 'string' },
        notes: { type: 'string' },
        status: { type: 'string', enum: [...CUSTOMER_STATUSES], default: 'LEAD' },
      },
      required: ['name'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: async (args, ctx) => {
      const body: Record<string, string> = {};
      for (const k of CUSTOMER_FIELDS) {
        const v = str(args[k]);
        if (v !== undefined) body[k] = v;
      }
      return textResult(await call(ctx, customersPOST, { method: 'POST', path: '/api/customers', body }));
    },
  },
  {
    name: 'update_customer',
    title: 'עדכון לקוח',
    description: 'Update an existing customer (get the id from search_customers). Send only the fields to change; an empty string clears an optional field (name can\'t be empty). Returns the updated customer. Business users only.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Customer id' },
        name: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        taxId: { type: 'string', description: 'ח.פ / ע.מ / ת.ז' },
        address: { type: 'string' },
        notes: { type: 'string' },
        status: { type: 'string', enum: [...CUSTOMER_STATUSES] },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: async (args, ctx) => {
      const id = str(args.id);
      if (!id) throw new ToolError('id is required');
      const body: Record<string, string> = {};
      for (const k of CUSTOMER_FIELDS) {
        if (typeof args[k] === 'string') body[k] = args[k] as string;
      }
      if (Object.keys(body).length === 0) throw new ToolError('Nothing to update: send at least one field (name, phone, email, taxId, address, notes, status)');
      return textResult(await call(ctx, customerPATCH, { method: 'PATCH', path: `/api/customers/${id}`, params: { id }, body }));
    },
  },
  {
    name: 'list_quotes',
    title: 'רשימת הצעות מחיר',
    description: `List quotes (newest first, up to 300) with customer, status, total and paid amount (${AGOROT}). Filter by free text (customer, title, number), status or customerId.`,
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        status: { type: 'string', enum: [...QUOTE_STATUSES] },
        customerId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => textResult(await call(ctx, quotesGET, {
      path: '/api/quotes', query: { q: str(args.q), status: str(args.status), customerId: str(args.customerId) },
    })),
  },
  {
    name: 'get_quote',
    title: 'פרטי הצעת מחיר',
    description: `Full quote: customer, editable draft fields, totals, payments/balance, receipts, versions and sendIssues (what blocks sending). Money is ${AGOROT}.`,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, quoteGET, { path: `/api/quotes/${id}`, params: { id } }));
    },
  },
  {
    name: 'create_quote',
    title: 'יצירת הצעת מחיר',
    description: 'Create a new DRAFT quote for a customer (empty, from a template), or copy an existing quote: mode "duplicate" = new number, mode "version" = same number, next version. Then fill it with update_quote.',
    inputSchema: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'Required unless fromQuoteId is given' },
        template: { type: 'string', enum: ['GENERAL', 'NIRO_BAR'], default: 'GENERAL' },
        fromQuoteId: { type: 'string' },
        mode: { type: 'string', enum: ['duplicate', 'version'] },
      },
    },
    run: async (args, ctx) => textResult(await call(ctx, quotesPOST, {
      method: 'POST', path: '/api/quotes',
      body: { customerId: str(args.customerId), template: str(args.template), fromQuoteId: str(args.fromQuoteId), mode: str(args.mode) },
    })),
  },
  {
    name: 'update_quote',
    title: 'עדכון הצעת מחיר',
    description: 'Change fields of a DRAFT quote (sent quotes are locked: create a new version with create_quote mode "version"). Totals are recalculated by the server; returns the new totals and sendIssues.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, changes: quoteChangesSchema }, required: ['id', 'changes'] },
    annotations: { idempotentHint: true },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      if (!args.changes || typeof args.changes !== 'object') throw new ToolError('חסר הפרמטר changes');
      const current = await call<{ draft: Record<string, unknown> }>(ctx, quoteGET, { path: `/api/quotes/${id}`, params: { id } });
      const draft = { ...current.draft, ...(args.changes as Record<string, unknown>) };
      return textResult(await call(ctx, quotePATCH, { method: 'PATCH', path: `/api/quotes/${id}`, params: { id }, body: draft }));
    },
  },
  {
    name: 'set_quote_status',
    title: 'שינוי סטטוס הצעה',
    description: 'Change a quote status. Allowed: DRAFT→SENT, SENT→APPROVED/REJECTED/EXPIRED, EXPIRED→APPROVED/REJECTED, REJECTED→APPROVED. Sending fails with the list of issues if the quote is incomplete.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['SENT', 'APPROVED', 'REJECTED', 'EXPIRED'] } }, required: ['id', 'status'] },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, quoteStatusPOST, { method: 'POST', path: `/api/quotes/${id}/status`, params: { id }, body: { status: requireStr(args, 'status') } }));
    },
  },
  {
    name: 'share_quote',
    title: 'קישור לשיתוף הצעה',
    description: 'Get the public link to the quote and a ready WhatsApp link with a message to the customer. Note: sharing a DRAFT marks it as SENT. Does not send anything by itself.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, quoteSharePOST, { method: 'POST', path: `/api/quotes/${id}/share`, params: { id } }));
    },
  },
  {
    name: 'design_quote',
    title: 'הצעת מחיר בתמונה',
    description: 'Create the designed NIRO BAR quote image (flyer) from a quote — the same locked template as the app\'s "הצעה מעוצבת". Only for quotes with template NIRO_BAR that have all the details needed to send (otherwise the error lists what is missing). Asynchronous: returns a jobId; poll get_generation_jobs until DONE (about 30-90 seconds), then get_image with the imageId to see it. The image is saved in the gallery, linked to the quote and the customer. Binding prices stay in the quote document itself.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Quote id' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, quoteDesignPOST, { method: 'POST', path: `/api/quotes/${id}/design`, params: { id } }));
    },
  },

  // Images
  {
    name: 'list_images',
    title: 'גלריית תמונות',
    description: 'List gallery images/videos (newest first, 48 per page). Each item has id and url (fetch it with the same Authorization header) — use get_image to see one. Pass nextCursor as cursor for the next page.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search in titles' },
        kind: { type: 'string', enum: ['image', 'video'] },
        style: { type: 'string', description: 'styleKey' },
        customerId: { type: 'string' },
        from: { type: 'string', description: 'yyyy-mm-dd' },
        to: { type: 'string', description: 'yyyy-mm-dd' },
        cursor: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => {
      const data = await call<{ items: { id: string; src: string }[]; nextCursor: string | null }>(ctx, galleryGET, {
        path: '/api/gallery',
        query: { q: str(args.q), kind: str(args.kind), style: str(args.style), customerId: str(args.customerId), from: str(args.from), to: str(args.to), cursor: str(args.cursor) },
      });
      return textResult({ ...data, items: data.items.map(({ src: _src, ...it }) => ({ ...it, url: mediaUrl(ctx, it.id) })) });
    },
  },
  {
    name: 'get_image',
    title: 'הצגת תמונה',
    description: 'Return a gallery image so you can see it, plus its details. variant "source" returns the original photo it was generated from.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        variant: { type: 'string', enum: ['result', 'source'], default: 'result' },
        maxWidth: { type: 'integer', minimum: 256, maximum: 2048, default: 1024 },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: true },
    run: async (args, ctx): Promise<ToolResult> => {
      const id = requireStr(args, 'id');
      const asset = await prisma.mediaAsset.findFirst({
        where: { AND: [mediaScope(ctx.user), { id, deletedAt: null }] },
        select: { id: true, kind: true, title: true, styleKey: true, prompt: true, url: true, sourceImageUrl: true, parentAssetId: true, customerId: true, createdAt: true },
      });
      if (!asset) throw new ToolError('התמונה לא נמצאה');
      const { url, sourceImageUrl, ...info } = asset;
      const details = { ...info, url: mediaUrl(ctx, asset.id), hasSource: Boolean(sourceImageUrl) };
      if (asset.kind !== 'image') return textResult({ ...details, note: 'זה סרטון — אפשר להוריד אותו מה-url עם אותו Authorization header' });
      const value = args.variant === 'source' ? sourceImageUrl : url;
      if (!value) throw new ToolError('לתמונה הזו אין תמונת מקור שמורה');
      const image = await storedImageForAgent(value, Math.min(Math.max(Number(args.maxWidth) || 1024, 256), 2048));
      return { content: [{ type: 'image', ...image }, { type: 'text', text: JSON.stringify(details, null, 2) }] };
    },
  },

  // Generation
  {
    name: 'list_styles',
    title: 'סגנונות סטודיו',
    description: 'Styles available for generate_image / generate_images_batch (styleKey, label, description).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => textResult(AGENT_STYLES.map(({ key, label, description }) => ({ styleKey: key, label, description }))),
  },
  {
    name: 'generate_image',
    title: 'גנרוט תמונה בודדת',
    description: 'Start one AI image generation in the studio from a source photo (referenceImageId or referenceImageUrl) or from text only (textOnly). Returns a jobId at once; the image takes ~20-60s — poll get_generation_jobs. Uses the account\'s image quota.',
    inputSchema: {
      type: 'object',
      properties: {
        ...referenceProps,
        textOnly: { type: 'boolean', description: 'Generate from customPrompt only, without a source photo' },
        styleKey: { type: 'string', description: 'From list_styles. Optional when customPrompt is given.' },
        customPrompt: { type: 'string', description: 'Extra instructions added to the style (or the whole prompt with rawPrompt)' },
        rawPrompt: { type: 'boolean', description: 'Use customPrompt as the entire prompt, ignoring the style' },
        title: { type: 'string', description: 'Title for the gallery' },
      },
    },
    run: async (args, ctx) => {
      const styleKey = str(args.styleKey);
      checkStyle(styleKey);
      const customPrompt = str(args.customPrompt);
      if (!styleKey && !customPrompt) throw new ToolError('צריך styleKey או customPrompt');
      const ref = await resolveReference(ctx, str(args.referenceImageId), str(args.referenceImageUrl));
      if (!ref && args.textOnly !== true) throw new ToolError('צריך referenceImageId או referenceImageUrl, או textOnly: true');
      const data = await call<{ jobId: string }>(ctx, generatePOST, {
        method: 'POST', path: '/api/studio/generate',
        body: { title: str(args.title) ?? getPreset(styleKey ?? '')?.label ?? '', styleKey, customPrompt, rawPrompt: args.rawPrompt === true, textOnly: !ref, ...ref },
      });
      return textResult({ jobId: data.jobId, status: 'PENDING', next: 'Poll get_generation_jobs with this jobId every ~10 seconds.' });
    },
  },
  {
    name: 'generate_images_batch',
    title: 'גנרוט מרובה',
    description: `Multi generation: start up to ${MAX_BATCH} generations as one batch (same style for all, unless an item overrides customPrompt). Each item needs a source photo. Returns one jobId per item; poll get_generation_jobs. Requires the multi-generation permission.`,
    inputSchema: {
      type: 'object',
      properties: {
        styleKey: { type: 'string', description: 'From list_styles' },
        customPrompt: { type: 'string', description: 'Instructions for all items' },
        items: {
          type: 'array', minItems: 1, maxItems: MAX_BATCH,
          items: { type: 'object', properties: { ...referenceProps, title: { type: 'string' }, customPrompt: { type: 'string', description: 'Overrides the batch customPrompt for this item' } } },
        },
      },
      required: ['items'],
    },
    run: async (args, ctx) => {
      const styleKey = str(args.styleKey);
      checkStyle(styleKey);
      const items = Array.isArray(args.items) ? args.items as Record<string, unknown>[] : [];
      if (items.length === 0) throw new ToolError('items ריק');
      if (items.length > MAX_BATCH) throw new ToolError(`עד ${MAX_BATCH} תמונות בבאץ' אחד`);
      if (!styleKey && !str(args.customPrompt) && items.some((it) => !str(it.customPrompt))) throw new ToolError('צריך styleKey או customPrompt');

      // Validate and download every source first, so a bad item fails before anything is charged.
      const refs = await Promise.all(items.map(async (it, i) => {
        const ref = await resolveReference(ctx, str(it.referenceImageId), str(it.referenceImageUrl)).catch((e) => {
          throw new ToolError(`פריט ${i + 1}: ${e instanceof Error ? e.message : 'תמונת מקור לא תקינה'}`);
        });
        if (!ref) throw new ToolError(`פריט ${i + 1}: חסרה תמונת מקור (referenceImageId או referenceImageUrl)`);
        return ref;
      }));

      const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const results: { index: number; jobId?: string; error?: string }[] = [];
      for (const [i, it] of items.entries()) {
        try {
          const { jobId } = await call<{ jobId: string }>(ctx, generatePOST, {
            method: 'POST', path: '/api/studio/generate',
            body: {
              title: str(it.title) ?? `${getPreset(styleKey ?? '')?.label ?? 'גנרוט מרובה'} ${i + 1}`,
              styleKey, customPrompt: str(it.customPrompt) ?? str(args.customPrompt), batchId, ...refs[i],
            },
          });
          results.push({ index: i + 1, jobId });
        } catch (err) {
          results.push({ index: i + 1, error: err instanceof Error ? err.message : 'נכשל' });
          if (i === 0) break; // permission / quota problems fail the first item — don't repeat them
        }
      }
      if (!results.some((r) => r.jobId)) throw new ToolError(results[0]?.error ?? 'הגנרוט נכשל');
      return textResult({ batchId, jobs: results, next: 'Poll get_generation_jobs with the jobIds every ~10 seconds.' });
    },
  },
  {
    name: 'get_generation_jobs',
    title: 'סטטוס גנרוט',
    description: `Status of up to ${MAX_JOBS_PER_POLL} generation jobs: PENDING / GENERATING / DONE / FAILED. When DONE, imageId is the new gallery image (see it with get_image).`,
    inputSchema: { type: 'object', properties: { jobIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_JOBS_PER_POLL } }, required: ['jobIds'] },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => {
      const ids = (Array.isArray(args.jobIds) ? args.jobIds : []).filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (ids.length === 0) throw new ToolError('חסר jobIds');
      if (ids.length > MAX_JOBS_PER_POLL) throw new ToolError(`עד ${MAX_JOBS_PER_POLL} jobIds בבקשה`);
      const jobs = await Promise.all(ids.map((id) => jobStatus(ctx, id)));
      const done = jobs.every((j) => j.status === 'DONE' || j.status === 'FAILED' || j.status === 'NOT_FOUND');
      return textResult({ allFinished: done, jobs });
    },
  },

  // Receipts
  {
    name: 'list_receipts',
    title: 'רשימת קבלות',
    description: `List receipts and cancellation documents (newest number first, up to 500) with customer, quote, total (${AGOROT}), status and payment methods. Filters: q (number, customer, description), from/to (payment date yyyy-mm-dd), method, customerId, quoteId.`,
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        from: { type: 'string', description: 'yyyy-mm-dd' },
        to: { type: 'string', description: 'yyyy-mm-dd' },
        method: { type: 'string', enum: [...PAYMENT_METHODS] },
        customerId: { type: 'string' },
        quoteId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => textResult(await call(ctx, receiptsGET, {
      path: '/api/receipts',
      query: { q: str(args.q), from: str(args.from), to: str(args.to), method: str(args.method), customerId: str(args.customerId), quoteId: str(args.quoteId) },
    })),
  },
  {
    name: 'get_receipt',
    title: 'פרטי קבלה',
    description: `One receipt: number, status (ISSUED / CANCELLED), the frozen document (snapshot: business, payer, payments, description), total (${AGOROT}), linked quote, cancellation document if any, and integrityOk.`,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, receiptGET, { path: `/api/receipts/${id}`, params: { id } }));
    },
  },
  {
    name: 'issue_receipt',
    title: 'הפקת קבלה',
    description: `Issue a receipt for money received. A receipt is a legal accounting document with a running number: it can NEVER be edited or deleted (only cancelled by a separate cancellation document). ` +
      `Two steps: first call WITHOUT confirm — nothing is issued, you get a preview (payer, payments, total, quote balance after this payment) and any problems. ` +
      `Show the preview to the user and ask for explicit approval; only then call again with the same input and confirm: true. ` +
      `Amounts are ${AGOROT}. payer defaults to the customer card (name, taxId, address, phone, email). If the customer has no address, set payer.addressExempt only when the user says the legal exemption applies. ` +
      `With quoteId: the quote must be sent (not a draft, not rejected) and the total can't exceed its open balance.`,
    inputSchema: {
      type: 'object',
      properties: {
        customerId: { type: 'string' },
        quoteId: { type: 'string', description: 'Optional: the quote this payment is for' },
        description: { type: 'string', description: 'What the money was received for (required)' },
        payments: {
          type: 'array', minItems: 1, maxItems: MAX_PAYMENT_LINES,
          items: {
            type: 'object',
            properties: {
              method: { type: 'string', enum: [...PAYMENT_METHODS] },
              amount: { type: 'integer', minimum: 1, description: AGOROT },
              receivedAt: { type: 'string', description: 'yyyy-mm-dd, not in the future; default today' },
              reference: { type: 'string', description: 'Transfer reference / Bit confirmation (optional)' },
            },
            required: ['method', 'amount'],
          },
        },
        payer: {
          type: 'object',
          description: 'Optional overrides; missing fields come from the customer card',
          properties: {
            name: { type: 'string' }, taxId: { type: 'string' }, address: { type: 'string' },
            addressExempt: { type: 'boolean' }, phone: { type: 'string' }, email: { type: 'string' },
          },
        },
        notes: { type: 'string' },
        confirm: { type: 'boolean', description: 'true only after the user approved the preview' },
      },
      required: ['customerId', 'description', 'payments'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: async (args, ctx) => {
      const customerId = requireStr(args, 'customerId');
      const quoteId = str(args.quoteId);
      const customer = await call<Record<string, unknown>>(ctx, customerGET, { path: `/api/customers/${customerId}`, params: { id: customerId } });
      const draft = receiptDraftFromArgs(args, customer);
      const total = receiptTotal(draft.payments);

      if (args.confirm !== true) {
        const fieldErrors = validateReceiptDraft(draft);
        const problems = Object.entries(fieldErrors).map(([k, v]) => `${k}: ${v}`);
        let quote: Record<string, unknown> | undefined;
        if (quoteId) {
          const q = await call<{ number: number; version: number; status: string; totals: { total: number }; paid: number; balance: number }>(
            ctx, quoteGET, { path: `/api/quotes/${quoteId}`, params: { id: quoteId } },
          );
          if (q.status === 'DRAFT') problems.push('quoteId: אי אפשר לרשום תשלום על טיוטה — שלח קודם את ההצעה');
          if (q.status === 'REJECTED') problems.push('quoteId: ההצעה סומנה כנדחתה');
          if (total > q.balance) problems.push(`payments: הסכום גבוה מהיתרה לתשלום בהצעה (${q.balance} אגורות)`);
          quote = { number: q.number, version: q.version, status: q.status, total: q.totals.total, paidBefore: q.paid, balanceBefore: q.balance, balanceAfter: Math.max(q.balance - total, 0) };
        }
        return textResult({
          preview: true,
          issued: false,
          message: problems.length
            ? 'Not issued. Fix the problems below, then preview again.'
            : 'Not issued yet. Show this to the user; after explicit approval call issue_receipt again with the same input and confirm: true.',
          problems,
          receipt: { customer: customer.name, payer: draft.payer, description: draft.description, payments: draft.payments, total, notes: draft.notes },
          quote,
        });
      }

      return textResult(await call(ctx, receiptsPOST, { method: 'POST', path: '/api/receipts', body: { ...draft, quoteId: quoteId ?? null } }));
    },
  },
  {
    name: 'cancel_receipt',
    title: 'ביטול קבלה',
    description: 'Cancel an issued receipt by issuing a cancellation document (the original stays, marked CANCELLED; this can\'t be undone). Two steps like issue_receipt: without confirm you get what will happen; call again with confirm: true only after the user explicitly approved. A reason is required.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, reason: { type: 'string' }, confirm: { type: 'boolean' } },
      required: ['id', 'reason'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      const reason = requireStr(args, 'reason');
      if (args.confirm !== true) {
        const r = await call<{ number: number; type: string; status: string; total: number; customer: { name: string } }>(ctx, receiptGET, { path: `/api/receipts/${id}`, params: { id } });
        return textResult({
          preview: true,
          cancelled: false,
          message: r.status !== 'ISSUED' || r.type !== 'RECEIPT'
            ? `This document can't be cancelled (type ${r.type}, status ${r.status}).`
            : 'Not cancelled yet. Show this to the user; after explicit approval call cancel_receipt again with confirm: true.',
          receipt: { number: r.number, customer: r.customer.name, total: r.total, status: r.status },
          reason,
        });
      }
      return textResult(await call(ctx, receiptCancelPOST, { method: 'POST', path: `/api/receipts/${id}/cancel`, params: { id }, body: { reason } }));
    },
  },
  {
    name: 'share_receipt',
    title: 'קישור לשיתוף קבלה',
    description: 'Get the link to the receipt document and a ready WhatsApp link to the customer. Does not send anything by itself.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (args, ctx) => {
      const id = requireStr(args, 'id');
      return textResult(await call(ctx, receiptSharePOST, { method: 'POST', path: `/api/receipts/${id}/share`, params: { id } }));
    },
  },

  // Data
  {
    name: 'get_dashboard',
    title: 'נתוני הדשבורד',
    description: `Business home-screen numbers: income this month and year (net of receipts), open quotes (count, total), outstanding balance, active/new customers, images made this month, upcoming events and recent activity. Money is ${AGOROT}.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_args, ctx) => textResult(await call(ctx, dashboardGET, { path: '/api/dashboard' })),
  },
];
