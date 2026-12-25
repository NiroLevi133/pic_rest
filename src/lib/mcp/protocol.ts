/**
 * Minimal MCP server over Streamable HTTP — stateless, JSON responses only
 * (no SSE, no sessions), which fits a serverless deploy. Spec: modelcontextprotocol.io.
 */

export const SERVER_INFO = { name: 'pic-rest', title: 'NIRO BAR — הצעות מחיר, תמונות וסטודיו AI', version: '1.0.0' };
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const INSTRUCTIONS = [
  'מערכת ניהול העסק של NIRO BAR: הצעות מחיר, גלריית תמונות, סטודיו AI ונתוני הדשבורד.',
  'All money values are integer agorot (₪1 = 100). Dates are yyyy-mm-dd.',
  'Image generation is asynchronous: generate_image / generate_images_batch return jobIds; poll get_generation_jobs until status is DONE or FAILED (usually 20-60 seconds), then use get_image with the imageId.',
  'Receipts are legal documents that can never be edited or deleted: issue_receipt and cancel_receipt first return a preview; show it to the user and call again with confirm: true only after explicit approval.',
  'To create a quote you need a customerId: find it with search_customers, or add a new customer with create_customer (search first to avoid duplicates).',
].join('\n');

export type JsonSchema = Record<string, unknown>;

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ToolDef<Ctx> {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (args: Record<string, unknown>, ctx: Ctx) => Promise<ToolResult>;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

export const RPC = { PARSE_ERROR: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

/** Throwing this inside a tool turns into a readable tool error (isError), not a protocol error. */
export class ToolError extends Error {}

export function textResult(value: unknown): ToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }] };
}

function rpcError(id: JsonRpcRequest['id'], code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleOne<Ctx>(msg: unknown, tools: ToolDef<Ctx>[], ctx: Ctx): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== 'object' || (msg as JsonRpcRequest).jsonrpc !== '2.0' || typeof (msg as JsonRpcRequest).method !== 'string') {
    return rpcError((msg as JsonRpcRequest)?.id ?? null, RPC.INVALID_REQUEST, 'Invalid JSON-RPC request');
  }
  const req = msg as JsonRpcRequest;
  const isNotification = req.id === undefined;
  const ok = (result: unknown): JsonRpcResponse | null => (isNotification ? null : { jsonrpc: '2.0', id: req.id ?? null, result });

  switch (req.method) {
    case 'initialize': {
      const asked = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '';
      return ok({
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({
        tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
      });
    case 'tools/call': {
      const name = req.params?.name;
      const tool = tools.find((t) => t.name === name);
      if (!tool) return isNotification ? null : rpcError(req.id, RPC.INVALID_PARAMS, `Unknown tool: ${String(name)}`);
      const args = (req.params?.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {}) as Record<string, unknown>;
      try {
        return ok(await tool.run(args, ctx));
      } catch (err) {
        if (!(err instanceof ToolError)) console.error(`[mcp] ${tool.name}`, err);
        const message = err instanceof ToolError ? err.message : `שגיאה פנימית בכלי ${tool.name}`;
        return ok({ content: [{ type: 'text', text: message }], isError: true } satisfies ToolResult);
      }
    }
    default:
      if (req.method.startsWith('notifications/')) return null;
      return isNotification ? null : rpcError(req.id, RPC.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
  }
}

/**
 * Handle one POSTed body (a message or a batch). Returns the JSON to send,
 * or null when everything was a notification (→ HTTP 202, empty body).
 */
export async function handleMcpBody<Ctx>(raw: string, tools: ToolDef<Ctx>[], ctx: Ctx): Promise<unknown | null> {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return rpcError(null, RPC.PARSE_ERROR, 'Parse error');
  }
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, RPC.INVALID_REQUEST, 'Empty batch');
    const out = (await Promise.all(body.map((m) => handleOne(m, tools, ctx)))).filter(Boolean);
    return out.length ? out : null;
  }
  return handleOne(body, tools, ctx);
}
