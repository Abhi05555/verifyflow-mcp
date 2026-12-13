import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig, ConfigError } from '../dist/config.js';
import { scrubVerification, dropProbeIpKeys } from '../dist/redact.js';
import { classifyVerifyError } from '../dist/api.js';
import { shapeVerification, shapeDomainCheck } from '../dist/format.js';
import { batchKey, canonicalEmail, dedupeKey, RateLimiter } from '../dist/verify.js';
import { normalizeDomain } from '../dist/server.js';
import { TEST_KEY, fakeTime, verdict } from './helpers.ts';

const API_IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{1,128}$/; // Idempotency-Key format from the VerifyFlow API documentation

test('config: defaults and bounds', () => {
  const c = loadConfig({ VERIFYFLOW_API_KEY: TEST_KEY });
  assert.equal(c.apiUrl, 'https://verifyflow-backend-229215104320.asia-southeast1.run.app');
  assert.equal(c.maxConcurrency, 5);
  assert.equal(c.maxPerMinute, 50);
  assert.throws(() => loadConfig({ VERIFYFLOW_MAX_CONCURRENCY: '6' }), ConfigError);
  assert.throws(() => loadConfig({ VERIFYFLOW_MAX_PER_MINUTE: '61' }), ConfigError);
  assert.equal(loadConfig({}).apiKey, null);
});

test('config: a malformed key is rejected without echoing it', () => {
  const secretish = 'vf_live_SHORTsecretVALUE';
  try { loadConfig({ VERIFYFLOW_API_KEY: secretish }); assert.fail('should throw'); }
  catch (e: any) { assert.ok(e instanceof ConfigError); assert.ok(!e.message.includes('SHORTsecretVALUE')); }
});

test('config: key may only travel over https (http only for localhost)', () => {
  assert.throws(() => loadConfig({ VERIFYFLOW_API_URL: 'http://evil.example' }), ConfigError);
  assert.throws(() => loadConfig({ VERIFYFLOW_API_URL: 'ftp://x.example' }), ConfigError);
  assert.throws(() => loadConfig({ VERIFYFLOW_API_URL: 'https://u:p@x.example' }), ConfigError);
  assert.equal(loadConfig({ VERIFYFLOW_API_URL: 'http://127.0.0.1:9999/' }).apiUrl, 'http://127.0.0.1:9999');
});

test('redaction: probe IP keys dropped at any depth, IP literals replaced', () => {
  const out: any = scrubVerification({
    reason: '550 from 192.0.2.44 and 2001:db8::1 rejected',
    probe_ip: '192.0.2.44', details: { source_ip: '192.0.2.1', smtp: { egress_ip: '192.0.2.2', local_bind_ip: '198.51.100.9', reply_text: 'hi 203.0.113.10' } },
    list: [{ actual_ip: 'x', note: '198.51.100.1' }],
  });
  const s = JSON.stringify(out);
  for (const ip of ['192.0.2.44', '192.0.2.1', '192.0.2.2', '198.51.100.9', '203.0.113.10', '198.51.100.1', '2001:db8::1']) assert.ok(!s.includes(ip), ip);
  assert.equal(out.probe_ip, undefined);
  assert.equal(out.details.smtp.local_bind_ip, undefined);
  assert.match(out.reason, /\[ip\]/);
  // Times such as 10:30 are not IPv6.
  assert.equal((scrubVerification({ reason: 'at 10:30:15' }) as any).reason, 'at 10:30:15');
});

test('redaction: domain checks keep the customer\'s own SPF ip4 literals', () => {
  const out: any = dropProbeIpKeys({ spf: 'v=spf1 ip4:192.0.2.10/32 ~all', probe_ip: '192.0.2.1' });
  assert.equal(out.spf, 'v=spf1 ip4:192.0.2.10/32 ~all');
  assert.equal(out.probe_ip, undefined);
});

test('error mapping covers every documented /v1/verify error', () => {
  const cases: Array<[number, string, string, boolean | null]> = [
    [400, 'invalid_email', 'fatal', false], [400, 'email_required', 'fatal', false],
    [400, 'invalid_idempotency_key', 'fatal', false], [400, 'malformed_json', 'fatal', false],
    [401, 'invalid_api_key', 'fatal', true], [402, 'insufficient_credits', 'fatal', true],
    [409, 'request_in_progress', 'retry', null], [413, 'request_too_large', 'fatal', false],
    [422, 'idempotency_key_reused', 'fatal', false], [428, 'terms_acceptance_required', 'fatal', true],
    [429, 'rate_limited', 'retry', null], [429, 'too_many_concurrent', 'retry', null],
    [503, 'auth_unavailable', 'retry', null], [503, 'verification_unavailable', 'retry', null],
    [503, 'paid_actions_paused', 'fatal', true], [503, 'api_not_configured', 'fatal', true],
    [500, 'http_500', 'retry', null], [404, 'http_404', 'fatal', false],
  ];
  for (const [status, code, kind, stop] of cases) {
    const r: any = classifyVerifyError(status, code.startsWith('http_') ? null : { code, error: 'x' }, null);
    assert.equal(r.kind, kind, `${status} ${code}`);
    if (stop !== null) assert.equal(r.stopBatch, stop, `${status} ${code} stopBatch`);
  }
  // Server Retry-After wins over the default.
  assert.equal((classifyVerifyError(429, { code: 'rate_limited' }, 7000) as any).retryAfterMs, 7000);
  // Without Retry-After: 30 s (v0.1.0 also waited 30 s: a 60 s default capped at 30 s).
  assert.equal((classifyVerifyError(429, { code: 'rate_limited' }, null) as any).retryAfterMs, 30000);
  // Charge state: only a 429 or a code returned before any check runs proves nothing was charged.
  const may = (status: number, body: any) => (classifyVerifyError(status, body, null) as any).mayHaveCharged;
  assert.equal(may(429, { code: 'rate_limited' }), false);
  assert.equal(may(429, null), false);
  // Treated conservatively: this response is not taken as proof that nothing was charged.
  assert.equal(may(503, { code: 'verification_unavailable', charged: false }), true);
  assert.equal(may(503, { code: 'auth_unavailable' }), false);
  assert.equal(may(409, { code: 'request_in_progress' }), true);
  for (const st of [500, 502, 503, 504]) assert.equal(may(st, null), true, `${st} without a code`);
});

test('shapeVerification: credits follow the server, replays cost nothing now', () => {
  const safe = shapeVerification(verdict('a@x.com', 'SAFE'), 'k1', true);
  assert.equal(safe.classification, 'SAFE');
  assert.equal(safe.billing.charged, true);
  assert.equal(safe.billing.credits_consumed, 1);
  assert.ok(safe.evidence?.control_evidence);
  const unk = shapeVerification(verdict('b@x.com', 'UNKNOWN'), 'k2', false);
  assert.equal(unk.billing.credits_consumed, 0);
  assert.equal(unk.evidence, undefined);
  const replay = shapeVerification(verdict('a@x.com', 'SAFE', { idempotent_replay: true }), 'k1', false);
  assert.equal(replay.billing.charged, true);
  assert.equal(replay.billing.credits_consumed, 0);
  assert.equal(replay.billing.idempotent_replay, true);
  // Older schema: whatever the server says about charging is what we report.
  const legacy = shapeVerification({ email: 'c@x.com', final_bucket: 'PROTECTED', charged: true, credits_remaining: 5 }, 'k3', false);
  assert.match(legacy.classification_meaning, /Older schema/);
  assert.equal(legacy.billing.credits_consumed, 1);
});

test('shapeDomainCheck on a /guest-check response (synthetic sample, production shape)', () => {
  const body = JSON.parse(readFileSync(new URL('./fixtures/guest-check-sample.json', import.meta.url), 'utf8'));
  const d: any = shapeDomainCheck(body, 'example.com', false);
  assert.equal(d.domain_health.score, 80);
  assert.equal(d.dns.mx.found, true);
  assert.equal(d.dns.dmarc.policy, 'reject');
  assert.equal(d.dns.dkim.status, 'inconclusive');
  assert.equal(d.dns.dkim.found, null);
  assert.equal(d.dns.dkim.selector_checked, 'default');
  assert.equal(d.blacklist.checked, false);
  assert.equal(d.sending_recommendation.decision, 'TEST BEFORE SENDING');
  assert.equal(d.sending_recommendation.overall_score, 77);
  assert.equal(d.caveats.length, 2);
  assert.equal(d.risk_indicators.role_based_address, undefined, 'role signal only for an email input');
  assert.equal(d.risk_indicators.free_email_provider, false);
  assert.match(d.dns.spf.record, /ip4:192\.0\.2\.10/);
});

test('shapeDomainCheck: a DKIM key at the default selector is reported as found', () => {
  const d: any = shapeDomainCheck({ addons: [{ key: 'domainIntelligence', score: 100, details: { mxRecords: ['mx.x.com'], spf: 'v=spf1 -all', dmarc: 'v=DMARC1; p=none', dkim: 'v=DKIM1; k=rsa; p=AAA' } }] }, 'x.com', false);
  assert.equal(d.dns.dkim.status, 'found');
  assert.equal(d.dns.dkim.found, true);
  assert.equal(d.dns.dmarc.policy, 'none');
  assert.ok(!d.caveats.some((c: string) => /DKIM/.test(c)));
});

test('shapeDomainCheck labels a run blacklist check as heuristic', () => {
  const d: any = shapeDomainCheck({ score: 90, addons: [{ key: 'blacklistMonitor', score: 95, details: { sendingIp: '192.0.2.1', listedOn: [], checked: ['zen.spamhaus.org'] } }] }, 'x.com', false);
  assert.equal(d.blacklist.checked, true);
  assert.equal(d.blacklist.heuristic, true);
  assert.deepEqual(d.blacklist.listed_on, []);
});

test('normalizeDomain', () => {
  assert.equal(normalizeDomain(' Acme.COM. '), 'acme.com');
  assert.equal(normalizeDomain('https://www.acme.com/path?q'), 'acme.com');
  assert.equal(normalizeDomain('mail.acme.co.uk'), 'mail.acme.co.uk');
  for (const bad of ['', 'localhost', '192.0.2.1', 'acme', 'a b.com', '-x.com']) assert.equal(normalizeDomain(bad), null, bad);
});

test('batch keys: deterministic, per email, valid for the API', () => {
  const k1 = batchKey('b1', ' <Jane@Acme.com> ');
  assert.equal(k1, batchKey('b1', 'Jane@Acme.com'));
  // The server compares emails exactly, so a different spelling must get a different key.
  assert.notEqual(k1, batchKey('b1', 'jane@acme.com'));
  assert.equal(canonicalEmail(' <Jane@Acme.com> '), 'Jane@Acme.com');
  assert.equal(dedupeKey(' <Jane@Acme.com> '), 'jane@acme.com');
  assert.notEqual(k1, batchKey('b2', 'Jane@Acme.com'));
  assert.notEqual(k1, batchKey('b1', 'John@Acme.com'));
  assert.match(k1, API_IDEMPOTENCY_RE);
});

test('rate limiter: never more than max starts in any 60 s window', async () => {
  const t = fakeTime();
  const lim = new RateLimiter(3, t.now, t.sleep);
  const starts: number[] = [];
  await Promise.all(Array.from({ length: 7 }, async () => { await lim.acquire(); starts.push(t.now()); }));
  assert.equal(starts.length, 7);
  starts.sort((a, b) => a - b);
  for (let i = 0; i + 3 < starts.length; i++) assert.ok(starts[i + 3]! - starts[i]! >= 60_000, `window at ${i}`);
});
