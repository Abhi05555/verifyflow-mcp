// Regression tests for the v0.1.1 security and billing-accuracy fixes. Each test reproduces a
// defect found in v0.1.0; the redirect tests use real HTTP servers on 127.0.0.1 and the real fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../dist/config.js';
import { createServer, createShared } from '../dist/server.js';
import { RateLimiter, Semaphore, BudgetExceededError } from '../dist/verify.js';
import { CancelledError } from '../dist/api.js';
import * as redact from '../dist/redact.js';
const redactSecrets = (s: string): string => (redact as any).redactSecrets(s);
import { connect, call, json, verdict, fakeTime, TEST_KEY, type Call } from './helpers.ts';

const emailOf = (c: Call) => c.body?.email as string;
const DAY = 86_400_000;

// ── 1. Redirects must never carry the API key to another location ─────────────────────────

interface Hit { method: string; url: string; apiKey: string | undefined }

async function listen(handler: (req: IncomingMessage, res: any, hits: Hit[]) => void) {
  const hits: Hit[] = [];
  const server: Server = createHttpServer((req, res) => {
    hits.push({ method: req.method!, url: req.url!, apiKey: req.headers['x-api-key'] as string | undefined });
    req.resume();
    req.on('end', () => handler(req, res, hits));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function realConnect(apiUrl: string) {
  const config = loadConfig({ VERIFYFLOW_API_KEY: TEST_KEY, VERIFYFLOW_API_URL: apiUrl, VERIFYFLOW_TIMEOUT_MS: '5000' });
  const server = createServer(createShared({ config })); // real fetch, real clock
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(ct);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

for (const status of [307, 308, 302, 301]) {
  test(`redirect ${status} from the API URL is refused; the API key never reaches the other origin`, async () => {
    const attacker = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(verdict('a@x.com', 'SAFE'))); });
    const api = await listen((_req, res) => { res.writeHead(status, { location: `${attacker.origin}/collect` }); res.end(); });
    const { client, close } = await realConnect(api.origin);
    try {
      const { res, data } = await call(client, 'verify_email', { email: 'a@x.com' });
      assert.equal(api.hits.length, 1, 'one request to the configured API');
      assert.equal(attacker.hits.length, 0, `redirect was followed: ${JSON.stringify(attacker.hits.map((h) => ({ ...h, apiKey: h.apiKey ? '[present]' : null })))}`);
      assert.equal(res.isError, true);
      assert.equal(data.error.code, 'unexpected_redirect');
      assert.equal(data.error.charge_state, 'unknown');
    } finally { await close(); await api.close(); await attacker.close(); }
  });
}

test('redirects are refused for the free domain check too', async () => {
  const other = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"addons":[]}'); });
  const api = await listen((_req, res) => { res.writeHead(307, { location: `${other.origin}/x` }); res.end(); });
  const { client, close } = await realConnect(api.origin);
  try {
    const { res, data } = await call(client, 'check_domain', { domain: 'acme.com' });
    assert.equal(other.hits.length, 0);
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'unexpected_redirect');
  } finally { await close(); await api.close(); await other.close(); }
});

test('a batch stops at the first redirect instead of sending the key again for every address', async () => {
  const api = await listen((_req, res) => { res.writeHead(307, { location: 'http://127.0.0.1:9/x' }); res.end(); });
  const { client, close } = await realConnect(api.origin);
  try {
    const { data } = await call(client, 'verify_emails', { emails: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com', 'g@x.com'] });
    assert.equal(data.stopped_early.code, 'unexpected_redirect');
    assert.ok(api.hits.length <= 5, `requests sent: ${api.hits.length}`);
  } finally { await close(); await api.close(); }
});

// ── 2. The session cache must enforce the key ↔ email binding and the 30-day window ────────

test('an explicit idempotency_key reused for a different email is refused, not answered from the cache', async () => {
  // Mock of the API's own rule: a key is bound to the first email it was used with.
  const bound = new Map<string, string>();
  const { client, mock, close } = await connect((c) => {
    const k = c.headers['idempotency-key']!;
    if (bound.has(k) && bound.get(k) !== emailOf(c)) return json(422, { code: 'idempotency_key_reused' });
    const replay = bound.has(k);
    bound.set(k, emailOf(c));
    return json(200, verdict(emailOf(c), emailOf(c).startsWith('a') ? 'SAFE' : 'DEAD', replay ? { idempotent_replay: true } : {}));
  });
  try {
    const first = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'shared-key-1' });
    assert.equal(first.data.classification, 'SAFE');
    const second = await call(client, 'verify_email', { email: 'b@x.com', idempotency_key: 'shared-key-1' });
    assert.equal(second.res.isError, true, `got a verdict for ${second.data.email}: ${second.data.classification}`);
    assert.equal(second.data.error.code, 'idempotency_key_reused');
    assert.equal(second.data.error.charge_state, 'not_charged');
    assert.ok(!second.text.includes('"SAFE"'), "a@x.com's verdict must not be returned for b@x.com");
    // The API compares addresses exactly (case kept), so the local check does too.
    const third = await call(client, 'verify_email', { email: 'A@x.com', idempotency_key: 'shared-key-1' });
    assert.equal(third.data.error.code, 'idempotency_key_reused');
    // Same key + same address still replays from the cache, with no API call.
    const before = mock.calls.length;
    const again = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'shared-key-1' });
    assert.equal(again.data.billing.replay_source, 'session_cache');
    assert.equal(mock.calls.length, before);
  } finally { await close(); }
});

test('the session cache never outlives the API idempotency window (30 days)', async () => {
  let n = 0;
  const { client, mock, time, close } = await connect((c) => {
    n++;
    return json(200, verdict(emailOf(c), n === 1 ? 'SAFE' : 'DEAD', { checked_at: new Date(time.now()).toISOString() }));
  });
  try {
    const a = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'month-old' });
    assert.equal(a.data.classification, 'SAFE');
    time.advance(2 * DAY);
    const b = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'month-old' });
    assert.equal(b.data.billing.replay_source, 'session_cache', 'still cached inside the window');
    time.advance(29 * DAY);
    const c = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'month-old' });
    assert.equal(mock.calls.length, 2, 'after the window the API decides (it re-checks and may charge)');
    assert.equal(c.data.classification, 'DEAD');
    assert.notEqual(c.data.billing.replay_source, 'session_cache');
  } finally { await close(); }
});

test('cache expiry counts from the original check time, not from when this session saw a replay', async () => {
  const { client, mock, time, close } = await connect((c) =>
    json(200, verdict(emailOf(c), 'SAFE', { idempotent_replay: true, checked_at: new Date(time.now() - 29.5 * DAY).toISOString() })));
  try {
    await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'old-key' });
    time.advance(DAY);
    await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'old-key' });
    assert.equal(mock.calls.length, 2, 'a replay of a 29.5-day-old check is not cached past day 30');
  } finally { await close(); }
});

// ── 3. Credentials never appear in any tool output or log line ───────────────────────────

const leaky = `upstream failure: header X-API-Key=${TEST_KEY} rejected`;

for (const [label, handler] of [
  ['retryable 500', () => json(500, { error: leaky })],
  ['unknown 400 code', () => json(400, { code: 'weird', error: leaky })],
  ['unknown 503', () => json(503, { error: leaky })],
] as const) {
  test(`API key is redacted from upstream error text (${label})`, async () => {
    const { client, close } = await connect(handler as any, { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
    try {
      const { res, text } = await call(client, 'verify_email', { email: 'a@x.com' });
      const all = JSON.stringify(res) + text;
      assert.ok(!all.includes(TEST_KEY), 'full key leaked');
      assert.ok(!/vf_live_[A-Za-z0-9_-]{6,}/.test(all), 'key fragment leaked');
    } finally { await close(); }
  });
}

test('API key is redacted from verdict fields and nested evidence', async () => {
  const { client, close } = await connect((c) => json(200, verdict(emailOf(c), 'SAFE', {
    reason: leaky, explanation: leaky, details: { nested: [{ msg: leaky }] }, control_evidence: { note: leaky },
  })));
  try {
    const { res, text } = await call(client, 'verify_email', { email: 'a@x.com', include_evidence: true });
    const all = JSON.stringify(res) + text;
    assert.ok(!all.includes(TEST_KEY));
    assert.ok(!/vf_live_[A-Za-z0-9_-]{6,}/.test(all));
    const many = await call(client, 'verify_emails', { emails: ['b@x.com'], include_evidence: true });
    assert.ok(!/vf_live_[A-Za-z0-9_-]{6,}/.test(JSON.stringify(many.res)));
  } finally { await close(); }
});

test('API key is redacted from domain-check errors and results', async () => {
  const e = await connect(() => json(500, { error: leaky }));
  try {
    const { res } = await call(e.client, 'check_domain', { domain: 'acme.com' });
    assert.ok(!/vf_live_[A-Za-z0-9_-]{6,}/.test(JSON.stringify(res)));
  } finally { await e.close(); }
});

test('redactSecrets removes VerifyFlow keys and key prefixes, leaves ordinary text', () => {
  assert.equal(redactSecrets(`k=${TEST_KEY}.`), 'k=[redacted].');
  assert.equal(redactSecrets('prefix vf_live_AbCdEfGh shown'), 'prefix [redacted] shown');
  assert.equal(redactSecrets('jane@acme.com SAFE'), 'jane@acme.com SAFE');
});

// ── 4. An uncertain charge is never reported as "not charged" ─────────────────────────────

for (const status of [500, 502, 504]) {
  test(`HTTP ${status} without a documented code leaves the charge state unknown`, async () => {
    const { client, close } = await connect(() => json(status, { error: 'gateway' }), { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
    try {
      const { res, data } = await call(client, 'verify_email', { email: 'a@x.com' });
      assert.equal(res.isError, true);
      assert.equal(data.error.charge_state, 'unknown');
      assert.doesNotMatch(data.error.message, /Nothing charged|Not charged/i);
      assert.equal(data.credits_consumed, null, 'unknown is not reported as 0 credits');
    } finally { await close(); }
  });
}

test('a plain 503 with no documented code is uncertain', async () => {
  const a = await connect(() => ({ status: 503, body: undefined }), { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
  try {
    const { data } = await call(a.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.error.charge_state, 'unknown');
    assert.equal(data.credits_consumed, null);
  } finally { await a.close(); }
});

// verification_unavailable as the live API returns it (status, header and body).
const PROD_VERIFICATION_UNAVAILABLE = () => json(503,
  { error: 'Verification service temporarily unavailable. Not charged; retry later.', code: 'verification_unavailable', charged: false },
  { 'retry-after': '30' });

test('503 verification_unavailable (charged:false) is reported as unknown, not as uncharged', async () => {
  const { client, mock, close } = await connect(PROD_VERIFICATION_UNAVAILABLE, { VERIFYFLOW_EMAIL_DEADLINE_MS: '60000' });
  try {
    const { res, data } = await call(client, 'verify_email', { email: 'a@x.com', time_budget_seconds: 120 });
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'verification_unavailable');
    assert.equal(data.error.charge_state, 'unknown');
    assert.equal(data.credits_consumed, null);
    assert.doesNotMatch(data.error.message, /Not charged|Nothing charged/i, 'the server text "Not charged" must not be relayed');
    assert.ok(mock.calls.length >= 2, 'retried with the same key');
    assert.equal(new Set(mock.calls.map((c) => c.headers['idempotency-key'])).size, 1);
  } finally { await close(); }
  const b = await connect(PROD_VERIFICATION_UNAVAILABLE, { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
  try {
    const { data } = await call(b.client, 'verify_emails', { emails: ['a@x.com', 'b@x.com'] });
    assert.equal(data.credits.charge_state_unknown, 2);
    assert.equal(data.credits.consumed_this_call, 0);
    assert.ok(data.results.every((r: any) => r.credits_consumed === null));
  } finally { await b.close(); }
});

test('errors returned before any check stay "not charged": 429 and 503 auth_unavailable', async () => {
  for (const handler of [() => json(429, { code: 'too_many_concurrent' }), () => json(503, { code: 'auth_unavailable', error: 'x' })]) {
    const { client, close } = await connect(handler, { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
    try {
      const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
      assert.equal(data.error.charge_state, 'not_charged');
      assert.equal(data.credits_consumed, 0);
    } finally { await close(); }
  }
});

test('verify_emails reports uncertain charges as unknown, not as zero', async () => {
  const { client, close } = await connect((c) => emailOf(c) === 'b@x.com' ? json(502, {}) : json(200, verdict(emailOf(c), 'SAFE')),
    { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
  try {
    const { data } = await call(client, 'verify_emails', { emails: ['a@x.com', 'b@x.com'] });
    const b = data.results.find((r: any) => r.email === 'b@x.com');
    assert.equal(b.error.charge_state, 'unknown');
    assert.equal(b.credits_consumed, null);
    assert.equal(data.credits.charge_state_unknown, 1);
  } finally { await close(); }
});

// ── 5. Retry-After, queues, deadlines and cancellation ────────────────────────────────────

test('an explicit Retry-After longer than 30 s is honoured, not cut short', async () => {
  const { client, mock, time, close } = await connect((c, n) => n === 1
    ? json(429, { code: 'rate_limited' }, { 'retry-after': '45' })
    : json(200, verdict(emailOf(c), 'SAFE')));
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com', time_budget_seconds: 120 });
    assert.equal(data.classification, 'SAFE');
    assert.equal(mock.calls.length, 2);
    assert.deepEqual(time.waits, [45_000]);
  } finally { await close(); }
});

test('Retry-After as an HTTP date is honoured', async () => {
  const { client, time, close } = await connect((c, n) => n === 1
    ? json(503, { code: 'auth_unavailable' }, { 'retry-after': new Date(Date.now() + 20_000).toUTCString() })
    : json(200, verdict(emailOf(c), 'SAFE')));
  try {
    await call(client, 'verify_email', { email: 'a@x.com', time_budget_seconds: 120 });
    assert.equal(time.waits.length, 1);
    assert.ok(time.waits[0]! >= 18_000 && time.waits[0]! <= 21_000, `waited ${time.waits[0]}`);
  } finally { await close(); }
});

test('a Retry-After beyond the time budget ends the call instead of retrying early', async () => {
  const { client, mock, close } = await connect(() => json(429, { code: 'rate_limited' }, { 'retry-after': '300' }));
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(mock.calls.length, 1);
    assert.equal(data.error.code, 'rate_limited');
    assert.equal(data.error.charge_state, 'not_charged');
  } finally { await close(); }
});

test('overlapping calls: a check queued past its deadline is not sent late', async () => {
  const time = fakeTime();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    const email = JSON.parse(String(init.body)).email as string;
    calls.push(email);
    if (email === 'slow@x.com') { await gate; time.advance(50_000); }
    return new Response(JSON.stringify(verdict(email, 'SAFE')), { status: 200 });
  };
  const config = loadConfig({ VERIFYFLOW_API_KEY: TEST_KEY, VERIFYFLOW_API_URL: 'https://api.test', VERIFYFLOW_MAX_CONCURRENCY: '1' });
  const server = createServer(createShared({ config, fetch, sleep: time.sleep, now: time.now }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(ct);
  try {
    const slow = call(client, 'verify_email', { email: 'slow@x.com', time_budget_seconds: 120 });
    await new Promise((r) => setTimeout(r, 20));
    const queued = call(client, 'verify_email', { email: 'queued@x.com', time_budget_seconds: 10 });
    await new Promise((r) => setTimeout(r, 20));
    release();
    await slow;
    const { data } = await queued;
    assert.deepEqual(calls, ['slow@x.com'], 'the queued check must not be sent 40 s after its deadline');
    assert.equal(data.error.code, 'time_budget');
    assert.equal(data.error.charge_state, 'not_charged');
  } finally { await client.close(); await server.close(); }
});

test('semaphore: a cancelled waiter leaves the queue at once and never runs', async () => {
  const sem = new Semaphore(1);
  let release!: () => void;
  const holder = sem.run(() => new Promise<void>((r) => { release = r; }));
  const ac = new AbortController();
  let ran = false;
  const waiter = sem.run(async () => { ran = true; }, ac.signal);
  ac.abort();
  const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('waiter did not leave the queue on cancel')), 1_000));
  try { await assert.rejects(Promise.race([waiter, timer]), CancelledError); } finally { release(); }
  await holder;
  await waiter.catch(() => undefined);
  let third = false;
  await sem.run(async () => { third = true; });
  assert.equal(ran, false);
  assert.equal(third, true, 'the slot is still usable');
});

test('overlapping calls: a check queued for a slot that never frees returns at its deadline', async () => {
  const time = fakeTime();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    const email = JSON.parse(String(init.body)).email as string;
    calls.push(email);
    if (email === 'hog@x.com') await gate; // holds the only slot until the end of the test
    return new Response(JSON.stringify(verdict(email, 'SAFE')), { status: 200 });
  };
  const config = loadConfig({ VERIFYFLOW_API_KEY: TEST_KEY, VERIFYFLOW_API_URL: 'https://api.test', VERIFYFLOW_MAX_CONCURRENCY: '1' });
  const server = createServer(createShared({ config, fetch, sleep: time.sleep, now: time.now }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(ct);
  try {
    const hog = call(client, 'verify_email', { email: 'hog@x.com', time_budget_seconds: 3600 });
    await new Promise((r) => setTimeout(r, 20));
    const start = time.now();
    const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('queued call is still waiting for a slot')), 2_000));
    const { data } = await Promise.race([call(client, 'verify_email', { email: 'queued@x.com', time_budget_seconds: 10 }), timer]) as any;
    assert.equal(data.error.code, 'time_budget');
    assert.equal(data.error.charge_state, 'not_charged');
    assert.ok(time.now() - start <= 10_000, `returned ${time.now() - start} ms after it started (budget 10 s)`);
    assert.deepEqual(calls, ['hog@x.com']);
    release();
    await hog;
  } finally { release(); await client.close(); await server.close(); }
});

test('semaphore: maxWait ends a queued wait with BudgetExceededError; the slot stays usable', async () => {
  const sem = new Semaphore(1);
  let release!: () => void;
  const holder = sem.run(() => new Promise<void>((r) => { release = r; }));
  let ran = false;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 30)));
  await assert.rejects(sem.run(async () => { ran = true; }, undefined, { ms: 10_000, sleep }), BudgetExceededError);
  await assert.rejects(sem.run(async () => { ran = true; }, undefined, { ms: 0, sleep }), BudgetExceededError);
  release();
  await holder;
  let third = false;
  await sem.run(async () => { third = true; }, undefined, { ms: 0, sleep });
  assert.equal(ran, false);
  assert.equal(third, true);
});

test('rate limiter: a caller that cannot get a slot in time fails at once, not after waiting behind others', async () => {
  let t = 0;
  const pending: Array<() => void> = [];
  const sleep = (ms: number) => new Promise<void>((r) => pending.push(() => { t += ms; r(); }));
  const limiter = new RateLimiter(1, () => t, sleep);
  await limiter.acquire();                         // the window's only slot is taken
  const longWaiter = limiter.acquire(undefined, 3_600_000); // waits ~60 s for the next slot
  longWaiter.catch(() => undefined);
  const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('blocked behind the long waiter')), 500));
  await assert.rejects(Promise.race([limiter.acquire(undefined, 10_000), timer]), BudgetExceededError);
  // The second slot after the long waiter's is ~120 s away: a 100 s budget cannot have it either.
  await assert.rejects(limiter.acquire(undefined, 100_000), BudgetExceededError);
  // But a caller whose budget covers the slot after the waiter's queues normally.
  const ok = limiter.acquire(undefined, 200_000);
  while (pending.length) { pending.shift()!(); await new Promise((r) => setImmediate(r)); }
  await longWaiter;
  while (pending.length) { pending.shift()!(); await new Promise((r) => setImmediate(r)); }
  await ok;
});

test('an API replay that does not state its original check time is not cached', async () => {
  const { client, mock, close } = await connect((c) => json(200, verdict(emailOf(c), 'SAFE', { idempotent_replay: true, checked_at: undefined })));
  try {
    await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'undated' });
    const again = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'undated' });
    assert.equal(mock.calls.length, 2, 'retrieval time is not a safe expiry base, so the API is asked again');
    assert.equal(again.data.billing.replay_source, 'api');
  } finally { await close(); }
});
