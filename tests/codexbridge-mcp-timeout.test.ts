import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexBridgeMcpClient } from '../src/background/mcp-client.ts';

function jsonRpcResponse(id: number, result: unknown, sessionId?: string): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (sessionId) headers.set('Mcp-Session-Id', sessionId);
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers });
}

test('10秒の専用timeoutはrunning_onlyのtools/callだけに適用する', async () => {
  const delays: number[] = [];
  const timeoutScheduler = {
    setTimeout(_callback: () => void, delayMs: number) { delays.push(delayMs); return delays.length; },
    clearTimeout() {},
  };
  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const { id, method } = payload;
    if (method === 'initialize') return jsonRpcResponse(id as number, { protocolVersion: '2025-03-26' }, 'timeout-session');
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return jsonRpcResponse(id as number, { tools: [
      { name: 'codex_threads', inputSchema: { properties: { running_only: { type: 'boolean' } } } },
      { name: 'codex_status' },
    ] });
    const name = (payload.params as { name?: string }).name;
    const result = name === 'codex_threads'
      ? { threads: [], external_threads: [], next_cursor: null }
      : { state: 'not_loaded', current_execution: { state: 'unknown' }, last_turn: { state: 'not_loaded' } };
    return jsonRpcResponse(id as number, { content: [{ type: 'text', text: JSON.stringify(result) }] });
  };
  const client = new CodexBridgeMcpClient('http://127.0.0.1:18000/mcp', '', {
    fetchImpl, timeoutMs: 4_000, timeoutScheduler,
  });
  await client.readThreads('machine-1', undefined, true);
  assert.deepEqual(delays, [4_000, 4_000, 4_000, 10_000]);
  delays.length = 0;
  await client.readThreads('machine-1');
  await client.readStatus('machine-1', 'thread-1');
  assert.deepEqual(delays, [4_000, 4_000]);
});
