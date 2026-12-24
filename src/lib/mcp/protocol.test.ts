import { describe, it, expect } from 'vitest';
import { handleMcpBody, RPC, ToolError, textResult, type ToolDef } from './protocol';

const tools: ToolDef<{ who: string }>[] = [
  { name: 'echo', title: 'Echo', description: 'echo', inputSchema: { type: 'object' }, run: async (args, ctx) => textResult({ args, who: ctx.who }) },
  { name: 'fails', title: 'Fails', description: 'x', inputSchema: { type: 'object' }, run: async () => { throw new ToolError('נכשל'); } },
  { name: 'crashes', title: 'Crashes', description: 'x', inputSchema: { type: 'object' }, run: async () => { throw new Error('secret detail'); } },
];
const run = (msg: unknown) => handleMcpBody(JSON.stringify(msg), tools, { who: 'u1' });

describe('mcp protocol', () => {
  it('initializes, echoing a supported protocol version', async () => {
    const res = await run({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) as any;
    expect(res.result.protocolVersion).toBe('2025-03-26');
    expect(res.result.capabilities.tools).toBeDefined();
    expect(res.result.serverInfo.name).toBe('pic-rest');
  });

  it('falls back to the latest version for unknown ones', async () => {
    const res = await run({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }) as any;
    expect(res.result.protocolVersion).toBe('2025-06-18');
  });

  it('lists tools without their implementation', async () => {
    const res = await run({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as any;
    expect(res.result.tools.map((t: any) => t.name)).toEqual(['echo', 'fails', 'crashes']);
    expect(res.result.tools[0].run).toBeUndefined();
  });

  it('calls a tool with arguments and context', async () => {
    const res = await run({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } }) as any;
    expect(JSON.parse(res.result.content[0].text)).toEqual({ args: { a: 1 }, who: 'u1' });
  });

  it('returns tool errors as isError results, hiding unexpected details', async () => {
    const a = await run({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fails' } }) as any;
    expect(a.result).toEqual({ content: [{ type: 'text', text: 'נכשל' }], isError: true });
    const b = await run({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'crashes' } }) as any;
    expect(b.result.isError).toBe(true);
    expect(b.result.content[0].text).not.toContain('secret');
  });

  it('reports unknown methods and tools', async () => {
    expect((await run({ jsonrpc: '2.0', id: 6, method: 'nope' }) as any).error.code).toBe(RPC.METHOD_NOT_FOUND);
    expect((await run({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope' } }) as any).error.code).toBe(RPC.INVALID_PARAMS);
  });

  it('answers nothing for notifications, and handles batches and bad JSON', async () => {
    expect(await run({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    const batch = await run([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]) as any[];
    expect(batch).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
    expect((await handleMcpBody('{not json', tools, { who: 'x' }) as any).error.code).toBe(RPC.PARSE_ERROR);
    expect((await run({ id: 1, method: 'ping' }) as any).error.code).toBe(RPC.INVALID_REQUEST);
  });
});
