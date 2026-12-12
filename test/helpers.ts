// Shared test helpers. Tests run against the compiled output in dist/ (what ships).
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../dist/config.js';
import { createServer, createShared } from '../dist/server.js';

export const TEST_KEY = 'vf_live_' + 'A'.repeat(43);

export interface Call { url: string; headers: Record<string, string>; body: any }

export type Handler = (call: Call, n: number) => { status: number; body?: unknown; headers?: Record<string, string> } | 'network_error' | 'timeout';

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { status, body, headers };
}

/** A fake fetch recording every call; tracks the peak number of requests in flight. */
export function mockFetch(handler: Handler, opts: { delayMs?: number } = {}) {
  const calls: Call[] = [];
  let inFlight = 0;
  const stats = { peakInFlight: 0 };
  const fetch = async (url: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = v;
    const call: Call = { url, headers, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    inFlight++;
    stats.peakInFlight = Math.max(stats.peakInFlight, inFlight);
    try {
      // A real macrotask gap so concurrent workers genuinely overlap.
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 2));
      const out = handler(call, calls.length);
      if (out === 'network_error') throw new TypeError('fetch failed');
      if (out === 'timeout') {
        const e = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        throw e;
      }
      return new Response(out.body === undefined ? '' : JSON.stringify(out.body), {
        status: out.status, headers: { 'content-type': 'application/json', ...(out.headers ?? {}) },
      });
    } finally {
      inFlight--;
    }
  };
  return { fetch, calls, stats };
}

/** Fake clock + sleep: sleeping advances the clock instantly and records the wait. */
export function fakeTime() {
  let t = 1_000_000;
  const waits: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) { const { CancelledError } = await import('../dist/api.js'); throw new CancelledError(); }
      waits.push(ms);
      t += ms;
      await new Promise((r) => setImmediate(r));
    },
    waits,
    /** Move the clock forward without sleeping (simulates time spent inside a request). */
    advance: (ms: number) => { t += ms; },
  };
}

/** A verdict body as /v1/verify returns it (buckets v2). */
export function verdict(email: string, bucket: 'SAFE' | 'CATCH_ALL' | 'UNKNOWN' | 'DEAD', extra: Record<string, unknown> = {}) {
  const charged = bucket !== 'UNKNOWN';
  return {
    email, valid: bucket === 'SAFE', status: bucket === 'DEAD' ? 'invalid' : 'valid', reason: `reason for ${bucket}`,
    final_bucket: bucket, category: bucket, bucket_schema: 2,
    reason_code: { SAFE: 'accepted_control_rejected', CATCH_ALL: 'catchall_control_accepted', UNKNOWN: 'smtp_temporary', DEAD: 'recipient_rejected' }[bucket],
    billable: charged, charged, credits_remaining: 100, request_id: `req-${email}`,
    risk_flags: { role: false, disposable: false, spam_trap: false, low_quality: null },
    provider: 'google', health_score: bucket === 'DEAD' ? null : 90,
    control_evidence: { source: 'probe', mode: 'fresh', checked_at: '2026-12-12T00:00:00Z', age_seconds: 1, mx_host: 'aspmx.l.google.com', mx_matches: true, fresh: true },
    checked_at: '2026-12-12T00:00:00Z',
    ...extra,
  };
}

export async function connect(handler: Handler, env: Record<string, string> = {}, fetchOpts: { delayMs?: number } = {}) {
  const mock = mockFetch(handler, fetchOpts);
  const time = fakeTime();
  const config = loadConfig({ VERIFYFLOW_API_KEY: TEST_KEY, VERIFYFLOW_API_URL: 'https://api.test', ...env });
  const shared = createShared({ config, fetch: mock.fetch, sleep: time.sleep, now: time.now });
  const server = createServer(shared);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  const close = async () => { await client.close(); await server.close(); };
  return { client, mock, time, close };
}

export async function call(client: Client, name: string, args: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  const res: any = await client.callTool({ name, arguments: args }, opts as any);
  return { res, data: res.structuredContent as any, text: (res.content?.[0]?.text ?? '') as string };
}
