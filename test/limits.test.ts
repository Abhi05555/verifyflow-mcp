// Rate, daily and monthly limits (paid /v1/verify) and free-check limits (/guest-check). Offline, fake fetch.
// Backend contract: 429 rate_limited (minute) is temporary; daily_limit_reached / monthly_credit_cap stop the
// batch until the UTC boundary; every 429 is returned before any check runs, so nothing is charged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyGuestLimit, classifyVerifyError, msToNextUtcDay } from '../dist/api.js';
import { call, connect, json, verdict } from './helpers.ts';

const sample = JSON.parse(readFileSync(new URL('./fixtures/guest-check-sample.json', import.meta.url), 'utf8'));
const emailOf = (c: any) => c.body.email as string;
const five = ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com'];

test('verify_emails: 429 daily_limit_reached stops the batch after one request; not charged; reset time and scope reported', async () => {
  const { client, mock, close } = await connect(() => json(429, { code: 'daily_limit_reached', scope: 'account_day', limit: 1000, retry_after: 40000, charged: false,
    error: 'Daily limit reached: 1000 requests per day for this account (resets 00:00 UTC).' }, { 'retry-after': '40000' }), { VERIFYFLOW_MAX_CONCURRENCY: '1' });
  try {
    const { data } = await call(client, 'verify_emails', { emails: five });
    assert.equal(mock.calls.length, 1);
    assert.equal(data.stopped_early.code, 'daily_limit_reached');
    assert.equal(data.stopped_early.retry_after_seconds, 40000);
    assert.equal(data.stopped_early.scope, 'account_day');
    assert.equal(data.credits.consumed_this_call, 0);
    const first = data.results[0];
    assert.equal(first.status, 'error');
    assert.equal(first.error.charge_state, 'not_charged');
    assert.equal(first.credits_consumed, 0);
    assert.match(first.error.message, /Daily API limit/);
    assert.deepEqual(data.results.slice(1).map((r: any) => r.status), ['not_attempted', 'not_attempted', 'not_attempted', 'not_attempted']);
    assert.equal(data.results[1].reason.code, 'daily_limit_reached');
  } finally { await close(); }
});

test('verify_email: 429 rate_limited with Retry-After 3 waits 3 s and retries with the same key', async () => {
  const keys: string[] = [];
  const { client, mock, time, close } = await connect((c, n) => {
    keys.push(c.headers['idempotency-key']!);
    return n === 1 ? json(429, { code: 'rate_limited', scope: 'account_minute', error: 'Rate limit: 60 requests per minute per account.' }, { 'retry-after': '3' }) : json(200, verdict(emailOf(c), 'SAFE'));
  });
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(data.status, 'verified');
    assert.equal(mock.calls.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.ok(time.waits.includes(3000));
  } finally { await close(); }
});

test('verify_emails: 429 monthly_credit_cap stops the batch; not charged', async () => {
  const { client, mock, close } = await connect(() => json(429, { code: 'monthly_credit_cap', scope: 'key_month', limit: 500, retry_after: 900000, charged: false }, { 'retry-after': '900000' }), { VERIFYFLOW_MAX_CONCURRENCY: '1' });
  try {
    const { data } = await call(client, 'verify_emails', { emails: five });
    assert.equal(mock.calls.length, 1);
    assert.equal(data.stopped_early.code, 'monthly_credit_cap');
    assert.equal(data.stopped_early.scope, 'key_month');
    assert.match(data.results[0].error.message, /Monthly credit limit/);
    assert.equal(data.results[0].error.charge_state, 'not_charged');
  } finally { await close(); }
});

test('verify_emails: a 429 without a known code but a Retry-After over an hour is treated as an exhausted quota', async () => {
  const { client, mock, close } = await connect(() => json(429, { error: 'quota' }, { 'retry-after': '86000' }), { VERIFYFLOW_MAX_CONCURRENCY: '1' });
  try {
    const { data } = await call(client, 'verify_emails', { emails: five });
    assert.equal(mock.calls.length, 1);
    assert.ok(data.stopped_early);
    assert.equal(data.stopped_early.retry_after_seconds, 86000);
    assert.equal(data.results[0].error.charge_state, 'not_charged');
  } finally { await close(); }
});

test('verify_email: rate_limited then daily_limit_reached reports the daily limit, not a rate limit', async () => {
  const { client, mock, close } = await connect((_c, n) => n === 1
    ? json(429, { code: 'rate_limited' }, { 'retry-after': '2' })
    : json(429, { code: 'daily_limit_reached', scope: 'key_day', retry_after: 5000 }, { 'retry-after': '5000' }));
  try {
    const { data } = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(mock.calls.length, 2);
    assert.equal(data.error.code, 'daily_limit_reached');
    assert.equal(data.error.scope, 'key_day');
    assert.equal(data.error.retry_after_seconds, 5000);
    assert.equal(data.error.charge_state, 'not_charged');
    assert.equal(data.credits_consumed, 0);
  } finally { await close(); }
});

test('verify_emails at the default concurrency: a daily limit sends at most one request per concurrency slot', async () => {
  const { client, mock, close } = await connect(() => json(429, { code: 'daily_limit_reached', retry_after: 40000 }, { 'retry-after': '40000' }));
  try {
    const { data } = await call(client, 'verify_emails', { emails: [...five, 'f@x.com', 'g@x.com', 'h@x.com', 'i@x.com', 'j@x.com'] });
    assert.ok(mock.calls.length <= 5, `${mock.calls.length} requests`);
    assert.equal(data.stopped_early.code, 'daily_limit_reached');
    assert.equal(data.credits.consumed_this_call, 0);
    assert.ok(data.results.every((r: any) => r.status === 'not_attempted' || r.error?.charge_state === 'not_charged'));
  } finally { await close(); }
});

test('classifyVerifyError: pause, account and auth-failure codes stop the batch and are not charged', () => {
  for (const [status, code] of [[503, 'api_paused'], [429, 'too_many_auth_failures'], [403, 'account_suspended'], [403, 'account_disabled'], [403, 'account_deleted']] as const) {
    const r: any = classifyVerifyError(status, { code, error: 'x', charged: false }, status === 429 ? 600_000 : null);
    assert.equal(r.kind, 'fatal', code);
    assert.equal(r.stopBatch, true, code);
    assert.ok(!r.mayHaveCharged, code);
  }
  // A temporary limit keeps the server's wording (which states the real limit) and stays retryable.
  const rl: any = classifyVerifyError(429, { code: 'rate_limited', error: 'Rate limit: 20 requests per minute for this API key.' }, 1000);
  assert.equal(rl.kind, 'retry');
  assert.match(rl.message, /20 requests per minute for this API key/);
  // A short Retry-After on an uncoded 429 is still a temporary limit.
  assert.equal((classifyVerifyError(429, null, 30_000) as any).kind, 'retry');
});

test('check_domain: daily limit is reported as daily (not retryable before 00:00 UTC) and no further request is sent', async () => {
  const { client, mock, close } = await connect(() => json(429, { code: 'daily_limit_reached', retry_after: 7200,
    error: 'Daily limit for free checks reached. Create a free account for more.' }, { 'retry-after': '7200' }));
  try {
    const a = await call(client, 'check_domain', { domain: 'acme.com' });
    assert.equal(a.res.isError, true);
    assert.equal(a.data.error.code, 'daily_limit_reached');
    assert.equal(a.data.error.retryable, false);
    assert.equal(a.data.error.retry_after_seconds, 7200);
    assert.match(a.data.error.message, /daily limit/i);
    const b = await call(client, 'check_domain', { domain: 'other.com' });
    assert.equal(b.data.error.code, 'daily_limit_reached');
    assert.equal(mock.calls.length, 1, 'the second call sent nothing');
  } finally { await close(); }
});

test('check_domain: minute limit surfaces retry_after_seconds; busy and guest_paused have their own codes', async () => {
  const replies = [
    json(429, { code: 'rate_limited', retry_after: 17, error: 'Too many requests. Please slow down.' }, { 'retry-after': '17' }),
    json(429, { code: 'busy', retry_after: 600, error: 'The free checker is busy. Please try again shortly.' }, { 'retry-after': '600' }),
    json(503, { code: 'guest_paused', error: 'The free checker is temporarily unavailable.' }, { 'retry-after': '300' }),
  ];
  const { client, close } = await connect((_c, n) => replies[n - 1]!);
  try {
    const rl = await call(client, 'check_domain', { domain: 'a.com' });
    assert.deepEqual([rl.data.error.code, rl.data.error.retry_after_seconds, rl.data.error.retryable], ['rate_limited', 17, true]);
    assert.doesNotMatch(rl.data.error.message, /30 per minute/);
    const busy = await call(client, 'check_domain', { domain: 'b.com' });
    assert.deepEqual([busy.data.error.code, busy.data.error.retryable], ['busy', true]);
    const paused = await call(client, 'check_domain', { domain: 'c.com' });
    assert.deepEqual([paused.data.error.code, paused.data.error.retry_after_seconds], ['guest_paused', 300]);
    assert.match(paused.data.error.message, /temporarily unavailable/);
  } finally { await close(); }
});

test('check_domain pacer: 25 calls inside a minute send at most the configured number; the rest are refused locally', async () => {
  const { client, mock, close } = await connect(() => json(200, sample), { VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE: '10', VERIFYFLOW_TIME_BUDGET_SECONDS: '10' });
  try {
    const out = await Promise.all(Array.from({ length: 25 }, (_v, i) => call(client, 'check_domain', { domain: `d${i}.com` })));
    assert.equal(mock.calls.length, 10);
    const refused = out.filter((o) => o.data.error?.code === 'local_rate_limited');
    assert.equal(refused.length, 15);
    for (const r of refused) { assert.equal(r.data.error.retryable, true); assert.equal(r.data.error.credits_consumed, 0); }
  } finally { await close(); }
});

test('check_domain pacer: a caller that can wait within its time budget is paced, not refused', async () => {
  const { client, mock, time, close } = await connect(() => json(200, sample), { VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE: '2', VERIFYFLOW_TIME_BUDGET_SECONDS: '90' });
  try {
    for (const d of ['a.com', 'b.com', 'c.com']) assert.equal((await call(client, 'check_domain', { domain: d })).data.status, 'checked');
    assert.equal(mock.calls.length, 3);
    assert.ok(time.waits.some((w) => w >= 59_000), 'the third check waited for the window');
  } finally { await close(); }
});

test('config: VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE is bounded by the server limit (20)', async () => {
  const { loadConfig } = await import('../dist/config.js');
  assert.equal(loadConfig({}).domainChecksPerMinute, 10);
  assert.equal(loadConfig({ VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE: '20' }).domainChecksPerMinute, 20);
  assert.throws(() => loadConfig({ VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE: '21' }));
  assert.throws(() => loadConfig({ VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE: '0' }));
});

test('classifyGuestLimit / msToNextUtcDay', () => {
  assert.equal(classifyGuestLimit(500, null, null), null);
  assert.equal(classifyGuestLimit(503, { code: 'other' }, null), null);
  assert.equal(msToNextUtcDay(Date.UTC(2026, 11, 31, 23, 59, 59)), 1000);
  const d: any = classifyGuestLimit(429, { code: 'daily_limit_reached' }, null);
  assert.ok(d.retryAfterMs > 0 && d.retryAfterMs <= 86_400_000);
});
