import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect, call, json, verdict, TEST_KEY, type Call } from './helpers.ts';

const sample = JSON.parse(readFileSync(new URL('./fixtures/guest-check-sample.json', import.meta.url), 'utf8'));
const emailOf = (c: Call) => c.body?.email as string;

test('tools/list: three tools with schemas and annotations', async () => {
  const { client, close } = await connect(() => json(500, {}));
  try {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    assert.deepEqual(Object.keys(byName).sort(), ['check_domain', 'verify_email', 'verify_emails']);
    assert.equal(byName.check_domain.annotations.readOnlyHint, true);
    assert.equal(byName.verify_email.annotations.readOnlyHint, false);
    assert.equal(byName.verify_emails.inputSchema.properties.emails.maxItems, 100);
    assert.match(byName.verify_emails.description, /NOT the VerifyFlow bulk engine/);
  } finally { await close(); }
});

test('verify_email: SAFE result, headers, evidence, key never in output', async () => {
  const { client, mock, close } = await connect((c) => json(200, verdict(emailOf(c), 'SAFE', { credits_remaining: 41 })));
  try {
    const { res, data, text } = await call(client, 'verify_email', { email: ' jane@acme.com ' });
    assert.equal(res.isError, undefined);
    assert.equal(data.classification, 'SAFE');
    assert.equal(data.billing.credits_consumed, 1);
    assert.equal(data.billing.credits_remaining, 41);
    assert.equal(data.risk_flags.spam_trap, false);
    assert.ok(data.evidence.control_evidence.fresh);
    assert.equal(mock.calls.length, 1);
    const c = mock.calls[0]!;
    assert.equal(c.url, 'https://api.test/v1/verify');
    assert.equal(c.headers['x-api-key'], TEST_KEY);
    assert.equal(c.body.email, 'jane@acme.com');
    assert.equal(c.headers['idempotency-key'], data.idempotency_key);
    assert.ok(!text.includes(TEST_KEY) && !JSON.stringify(res).includes(TEST_KEY));
  } finally { await close(); }
});

test('verify_email: UNKNOWN is free; caller key is passed through; replay is reported as no new charge', async () => {
  const { client, mock, close } = await connect((c, n) => json(200, verdict(emailOf(c), n === 1 ? 'UNKNOWN' : 'SAFE', n === 2 ? { idempotent_replay: true } : {})));
  try {
    const a = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'lead-42' });
    assert.equal(a.data.billing.charged, false);
    assert.equal(a.data.billing.credits_consumed, 0);
    assert.equal(mock.calls[0]!.headers['idempotency-key'], 'lead-42');
    const b = await call(client, 'verify_email', { email: 'a@x.com', idempotency_key: 'lead-42' });
    assert.equal(b.data.billing.idempotent_replay, true);
    assert.equal(b.data.billing.credits_consumed, 0);
  } finally { await close(); }
});

test('verify_email: insufficient credits is an error with nothing charged, no retry', async () => {
  const { client, mock, close } = await connect(() => json(402, { error: 'No credits remaining.', code: 'insufficient_credits', charged: false }));
  try {
    const { res, data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'insufficient_credits');
    assert.equal(data.error.charge_state, 'not_charged');
    assert.equal(data.credits_consumed, 0);
    assert.equal(mock.calls.length, 1);
  } finally { await close(); }
});

test('verify_email: 429 honours Retry-After and retries with the same key', async () => {
  const { client, mock, time, close } = await connect((c, n) => n === 1
    ? json(429, { code: 'rate_limited' }, { 'retry-after': '7' })
    : json(200, verdict(emailOf(c), 'DEAD')));
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.classification, 'DEAD');
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[0]!.headers['idempotency-key'], mock.calls[1]!.headers['idempotency-key']);
    assert.ok(time.waits.includes(7000));
  } finally { await close(); }
});

test('verify_email: timeout, then in-progress, then replay — one key throughout', async () => {
  const seq = ['timeout', 'network_error', 'busy', 'ok'];
  const { client, mock, close } = await connect((c, n) => {
    const s = seq[n - 1];
    if (s === 'timeout' || s === 'network_error') return s;
    if (s === 'busy') return json(409, { code: 'request_in_progress', retry_after: 5 });
    return json(200, verdict(emailOf(c), 'SAFE', { idempotent_replay: true }));
  });
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.classification, 'SAFE');
    assert.equal(data.billing.idempotent_replay, true);
    assert.equal(new Set(mock.calls.map((c) => c.headers['idempotency-key'])).size, 1);
    assert.equal(mock.calls.length, 4);
  } finally { await close(); }
});

test('verify_email: gives up at the deadline; charge state reflects whether the server may have run', async () => {
  const a = await connect(() => json(503, { code: 'verification_unavailable' }, { 'retry-after': '30' }), { VERIFYFLOW_EMAIL_DEADLINE_MS: '60000' });
  try {
    const { res, data } = await call(a.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'verification_unavailable');
    // Treated conservatively: this code is not taken as proof that nothing was charged.
    assert.equal(data.error.charge_state, 'unknown');
    assert.equal(a.mock.calls.length, 2);
  } finally { await a.close(); }
  const b = await connect(() => 'timeout', { VERIFYFLOW_EMAIL_DEADLINE_MS: '5000' });
  try {
    const { data } = await call(b.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.error.charge_state, 'unknown');
    assert.match(data.note, /same idempotency key/);
  } finally { await b.close(); }
});

test('verify_email: probe IPs never reach the client even if the API leaks one', async () => {
  const { client, close } = await connect((c) => json(200, verdict(emailOf(c), 'DEAD', {
    reason: '550 5.1.1 rejected for 192.0.2.44', probe_ip: '198.51.100.33', details: { source_ip: '203.0.113.34', mx: 'mx.acme.com' },
  })));
  try {
    const { res } = await call(client, 'verify_email', { email: 'a@acme.com' });
    const s = JSON.stringify(res);
    for (const ip of ['192.0.2.44', '198.51.100.33', '203.0.113.34']) assert.ok(!s.includes(ip), ip);
    assert.ok(s.includes('mx.acme.com'));
  } finally { await close(); }
});

test('verify_email: invalid key and missing key', async () => {
  const a = await connect(() => json(401, { code: 'invalid_api_key', error: 'Missing or malformed API key.' }));
  try {
    const { data } = await call(a.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.error.code, 'invalid_api_key');
  } finally { await a.close(); }
  const b = await connect(() => json(200, {}), { VERIFYFLOW_API_KEY: '' });
  try {
    const { res, data } = await call(b.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'api_key_missing');
    assert.equal(b.mock.calls.length, 0);
  } finally { await b.close(); }
});

test('verify_emails: totals, credits, de-duplication, concurrency cap, progress', async () => {
  const buckets = ['SAFE', 'CATCH_ALL', 'UNKNOWN', 'DEAD'] as const;
  const { client, mock, close } = await connect((c) => {
    const i = Number(emailOf(c).split('@')[0]!.slice(1));
    return json(200, verdict(emailOf(c), buckets[i % 4]!, { credits_remaining: 1000 - i }));
  }, {}, { delayMs: 5 });
  try {
    const emails = Array.from({ length: 40 }, (_, i) => `u${i}@x.com`);
    const progress: number[] = [];
    const { data } = await call(client, 'verify_emails', { emails: [...emails, 'U0@X.com', ' u1@x.com ', '  '] },
      { onprogress: (p: any) => progress.push(p.progress) });
    assert.equal(data.requested, 43);
    assert.equal(data.unique_emails, 40);
    assert.equal(data.duplicates_skipped, 2);
    assert.equal(data.blank_entries_skipped, 1);
    assert.deepEqual(data.totals, { SAFE: 10, CATCH_ALL: 10, UNKNOWN: 10, DEAD: 10, errors: 0, not_attempted: 0 });
    assert.equal(data.credits.consumed_this_call, 30, 'UNKNOWN is not charged');
    assert.equal(data.credits.remaining, 1000 - 39);
    assert.equal(mock.calls.length, 40);
    assert.ok(mock.stats.peakInFlight <= 5, `peak ${mock.stats.peakInFlight}`);
    assert.ok(mock.stats.peakInFlight >= 2, 'requests actually overlap');
    assert.equal(data.results[0].email, 'u0@x.com');
    assert.equal(data.results[0].evidence, undefined);
    assert.equal(progress.at(-1), 40);
    assert.match(data.mode, /not the VerifyFlow bulk engine/);
  } finally { await close(); }
});

test('verify_emails: stops early on insufficient credits; rest not attempted, not charged', async () => {
  let charged = 0;
  const { client, close } = await connect((c) => {
    if (charged >= 3) return json(402, { code: 'insufficient_credits', charged: false });
    charged++;
    return json(200, verdict(emailOf(c), 'SAFE'));
  });
  try {
    const emails = Array.from({ length: 20 }, (_, i) => `u${i}@x.com`);
    const { res, data } = await call(client, 'verify_emails', { emails });
    assert.equal(res.isError, undefined, 'partial success is not a tool error');
    assert.equal(data.stopped_early.code, 'insufficient_credits');
    assert.equal(data.totals.SAFE, 3);
    assert.equal(data.credits.consumed_this_call, 3);
    assert.equal(data.totals.SAFE + data.totals.errors + data.totals.not_attempted, 20);
    assert.ok(data.totals.not_attempted > 0);
    assert.match(data.resume_hint, /again today .*without a second charge/);
  } finally { await close(); }
});

test('verify_emails: re-running with the same batch_id reuses every key (no double charge)', async () => {
  const seen = new Map<string, string>();
  const { client, mock, close } = await connect((c) => {
    const key = c.headers['idempotency-key']!;
    const replay = seen.has(key);
    if (replay) assert.equal(seen.get(key), emailOf(c), 'a key is never reused for another email');
    seen.set(key, emailOf(c));
    return json(200, verdict(emailOf(c), 'SAFE', replay ? { idempotent_replay: true } : {}));
  });
  try {
    const emails = ['a@x.com', 'b@x.com', 'c@x.com'];
    const first = await call(client, 'verify_emails', { emails, fresh: true });
    assert.equal(first.data.credits.consumed_this_call, 3);
    assert.match(first.data.batch_id, /^[a-f0-9]{32}$/);
    const again = await call(client, 'verify_emails', { emails: ['b@x.com', ' <a@x.com> ', 'c@x.com', 'd@x.com'], batch_id: first.data.batch_id });
    assert.equal(again.data.credits.consumed_this_call, 1);
    assert.equal(again.data.credits.replayed_already_charged, 3);
    assert.equal(again.data.totals.errors, 0);
    // The three finished addresses come from the session cache: no API call, clearly marked.
    assert.equal(mock.calls.length, 4);
    const cachedRows = again.data.results.filter((r: any) => r.billing?.replay_source === 'session_cache');
    assert.equal(cachedRows.length, 3);
    assert.ok(cachedRows.every((r: any) => r.billing.idempotent_replay === true && r.billing.credits_consumed === 0 && /cache/i.test(r.billing.note)));
    // A different spelling is a different address to the server: new key, never a 422.
    const respelled = await call(client, 'verify_emails', { emails: ['B@x.com'], batch_id: first.data.batch_id });
    assert.equal(respelled.data.totals.errors, 0);
    assert.equal(respelled.data.credits.consumed_this_call, 1);
    // A different batch_id gets different keys.
    const other = await call(client, 'verify_emails', { emails: ['a@x.com'], batch_id: 'other-batch' });
    assert.equal(other.data.credits.consumed_this_call, 1);
  } finally { await close(); }
});

test('verify_emails: per-email failures do not stop the batch; all-failed is a tool error', async () => {
  const a = await connect((c) => emailOf(c) === 'bad' ? json(400, { code: 'invalid_email' }) : json(200, verdict(emailOf(c), 'DEAD')));
  try {
    const { data } = await call(a.client, 'verify_emails', { emails: ['bad', 'ok@x.com'] });
    assert.equal(data.totals.errors, 1);
    assert.equal(data.totals.DEAD, 1);
    assert.equal(data.stopped_early, null);
  } finally { await a.close(); }
  const b = await connect(() => json(401, { code: 'invalid_api_key' }));
  try {
    const { res, data } = await call(b.client, 'verify_emails', { emails: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com', 'g@x.com'] });
    assert.equal(res.isError, true);
    assert.equal(data.stopped_early.code, 'invalid_api_key');
    assert.ok(b.mock.calls.length <= 5, 'no new requests after the key is rejected');
  } finally { await b.close(); }
});

test('verify_emails: input limits are enforced by the schema', async () => {
  const { client, mock, close } = await connect(() => json(200, {}));
  try {
    const tooMany = Array.from({ length: 101 }, (_, i) => `u${i}@x.com`);
    let rejected = false;
    try {
      const r: any = await client.callTool({ name: 'verify_emails', arguments: { emails: tooMany } });
      rejected = r.isError === true;
    } catch { rejected = true; }
    assert.ok(rejected);
    assert.equal(mock.calls.length, 0);
  } finally { await close(); }
});

test('check_domain: shapes the production response, sends no API key, costs nothing', async () => {
  const { client, mock, close } = await connect(() => json(200, sample));
  try {
    const { data } = await call(client, 'check_domain', { domain: 'https://www.Example.com/' });
    assert.equal(data.status, 'checked');
    assert.equal(data.domain, 'example.com');
    assert.equal(data.blacklist.checked, false);
    assert.equal(data.dns.dmarc.policy, 'reject');
    assert.equal(mock.calls[0]!.url, 'https://api.test/guest-check');
    assert.deepEqual(mock.calls[0]!.body, { domain: 'example.com' });
    assert.equal(mock.calls[0]!.headers['x-api-key'], undefined);
  } finally { await close(); }
});

test('check_domain: email input, invalid input, rate limit', async () => {
  const { client, mock, close } = await connect((_c, n) => n === 1 ? json(200, sample) : json(429, { error: 'Too many requests. Please slow down.' }, { 'retry-after': '42' }));
  try {
    const e = await call(client, 'check_domain', { domain: 'Jane.Doe@Example.com' });
    assert.deepEqual(mock.calls[0]!.body, { email: 'Jane.Doe@example.com' });
    assert.equal(typeof e.data.risk_indicators.role_based_address, 'boolean');
    const bad = await call(client, 'check_domain', { domain: 'not a domain' });
    assert.equal(bad.res.isError, true);
    assert.equal(bad.data.error.code, 'invalid_domain');
    const rl = await call(client, 'check_domain', { domain: 'acme.com' });
    assert.equal(rl.data.error.code, 'rate_limited');
    assert.equal(rl.data.error.retry_after_seconds, 42);
  } finally { await close(); }
});

test('check_domain works without an API key', async () => {
  const { client, close } = await connect(() => json(200, sample), { VERIFYFLOW_API_KEY: '' });
  try {
    const { data } = await call(client, 'check_domain', { domain: 'example.com' });
    assert.equal(data.status, 'checked');
  } finally { await close(); }
});

test('default replay scope: same address, same UTC day — shared by both tools, survives a lost response', async () => {
  const seen = new Map<string, string>();
  const { client, mock, time, close } = await connect((c) => {
    const key = c.headers['idempotency-key']!;
    const replay = seen.has(key);
    seen.set(key, emailOf(c));
    return json(200, verdict(emailOf(c), 'SAFE', replay ? { idempotent_replay: true } : {}));
  });
  try {
    const a = await call(client, 'verify_emails', { emails: ['a@x.com', 'b@x.com'] });
    assert.equal(a.data.batch_id, null);
    assert.match(a.data.replay_scope, /^UTC day \d{4}-\d{2}-\d{2}$/);
    assert.equal(a.data.credits.consumed_this_call, 2);
    // The model retries a superset after (say) a timeout: only the new address is charged.
    const b = await call(client, 'verify_emails', { emails: ['b@x.com', 'a@x.com', 'c@x.com'] });
    assert.equal(b.data.credits.consumed_this_call, 1);
    assert.equal(b.data.credits.replayed_already_charged, 2);
    // verify_email shares the scope.
    const s1 = await call(client, 'verify_email', { email: 'c@x.com' });
    assert.equal(s1.data.billing.credits_consumed, 0);
    assert.equal(s1.data.billing.idempotent_replay, true);
    // fresh forces a new check.
    const s2 = await call(client, 'verify_email', { email: 'c@x.com', fresh: true });
    assert.equal(s2.data.billing.credits_consumed, 1);
    // Next UTC day: a new check.
    time.sleep(24 * 3600 * 1000);
    const s3 = await call(client, 'verify_email', { email: 'c@x.com' });
    assert.equal(s3.data.billing.credits_consumed, 1);
    assert.equal(mock.calls.length, 5, 'repeats inside the session are served from the cache');
  } finally { await close(); }
});

test('replay after a restart comes from the API and is labelled as such', async () => {
  const seen = new Set<string>();
  const handler = (c: Call) => {
    const key = c.headers['idempotency-key']!;
    const replay = seen.has(key);
    seen.add(key);
    return json(200, verdict(emailOf(c), 'DEAD', replay ? { idempotent_replay: true } : {}));
  };
  const first = await connect(handler);
  try { await call(first.client, 'verify_email', { email: 'a@x.com' }); } finally { await first.close(); }
  const second = await connect(handler); // new process: empty session cache, same UTC day
  try {
    const { data } = await call(second.client, 'verify_email', { email: 'a@x.com' });
    assert.equal(second.mock.calls.length, 1);
    assert.equal(data.billing.idempotent_replay, true);
    assert.equal(data.billing.replay_source, 'api');
    assert.equal(data.billing.credits_consumed, 0);
    assert.match(data.billing.note, /Replayed by VerifyFlow/);
  } finally { await second.close(); }
});

test('time budget: a full per-minute window returns partial results, never a timeout; resuming is free', async () => {
  const { client, mock, time, close } = await connect((c) => json(200, verdict(emailOf(c), 'SAFE')), { VERIFYFLOW_MAX_PER_MINUTE: '10' });
  try {
    const emails = Array.from({ length: 30 }, (_, i) => `t${i}@x.com`);
    const a = await call(client, 'verify_emails', { emails });
    assert.equal(a.res.isError, undefined, 'partial progress is not a tool error');
    assert.equal(a.data.time_budget_reached, true);
    assert.equal(a.data.totals.SAFE, 10);
    assert.equal(a.data.totals.not_attempted, 20);
    assert.ok(a.data.results.filter((r: any) => r.status === 'not_attempted').every((r: any) => r.reason.code === 'time_budget' && r.credits_consumed === 0));
    assert.equal(a.data.credits.consumed_this_call, 10);
    assert.match(a.data.resume_hint, /again today/);
    assert.equal(mock.calls.length, 10);
    time.advance(61_000);
    const b = await call(client, 'verify_emails', { emails });
    assert.equal(b.data.credits.replayed_already_charged, 10);
    assert.equal(b.data.credits.consumed_this_call, 10);
    assert.equal(b.data.totals.SAFE, 20);
    assert.equal(mock.calls.length, 20, 'finished addresses cost no API calls on resume');
  } finally { await close(); }
});

test('time budget: slow checks stop new starts in time and the call still returns', async () => {
  let clock: { advance: (ms: number) => void } | null = null;
  const { client, time, close } = await connect((c) => { clock?.advance(5_000); return json(200, verdict(emailOf(c), 'DEAD')); });
  clock = time;
  try {
    const start = time.now();
    const emails = Array.from({ length: 40 }, (_, i) => `s${i}@x.com`);
    const { res, data } = await call(client, 'verify_emails', { emails, time_budget_seconds: 45 });
    assert.equal(res.isError, undefined);
    assert.equal(data.time_budget_reached, true);
    assert.ok(data.totals.DEAD > 0 && data.totals.DEAD < 40, `verified ${data.totals.DEAD}`);
    assert.equal(data.totals.DEAD + data.totals.not_attempted + data.totals.errors, 40);
    assert.ok(time.now() - start <= 45_000 + 5 * 5_000, 'no new check starts after the cut-off');
  } finally { await close(); }
});

test('time budget: verify_email gives up cleanly when no rate-limit slot frees in time', async () => {
  const { client, mock, close } = await connect((c) => json(200, verdict(emailOf(c), 'SAFE')), { VERIFYFLOW_MAX_PER_MINUTE: '1' });
  try {
    await call(client, 'verify_email', { email: 'a@x.com' });
    const { res, data } = await call(client, 'verify_email', { email: 'b@x.com', time_budget_seconds: 10 });
    assert.equal(res.isError, true);
    assert.equal(data.error.code, 'time_budget');
    assert.equal(data.error.charge_state, 'not_charged');
    assert.equal(mock.calls.length, 1, 'nothing was sent');
  } finally { await close(); }
});

test('check_domain labels the health score as limited / potentially understated', async () => {
  const { client, close } = await connect(() => json(200, sample));
  try {
    const { data } = await call(client, 'check_domain', { domain: 'example.com' });
    assert.equal(data.domain_health.score_reliability, 'limited');
    assert.match(data.domain_health.score_note, /understated/);
    assert.equal(data.sending_recommendation.reliability, 'limited');
    assert.equal(data.dns.dkim.status, 'inconclusive');
  } finally { await close(); }
});
