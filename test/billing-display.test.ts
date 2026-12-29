// Replayed results report the balance at their original check; batch totals use only fresh balances.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, connect, json, verdict } from './helpers.ts';

test('a replayed result labels its credits_remaining as of the original check; the batch remaining ignores it', async () => {
  let balance = 50;
  const seen = new Set<string>();
  const { client, close } = await connect((c) => {
    const key = c.headers['idempotency-key']!;
    const replay = seen.has(key);
    seen.add(key);
    if (!replay) balance--;
    return json(200, verdict(c.body.email, 'SAFE', { credits_remaining: balance, ...(replay ? { idempotent_replay: true } : {}) }));
  });
  try {
    const first = await call(client, 'verify_email', { email: 'a@x.com' });
    assert.equal(first.data.billing.credits_remaining, 49);
    assert.equal(first.data.billing.credits_remaining_as_of, undefined);
    const batch = await call(client, 'verify_emails', { emails: ['b@x.com', 'a@x.com'] });
    const replayed = batch.data.results.find((r: any) => r.email === 'a@x.com');
    assert.equal(replayed.billing.idempotent_replay, true);
    assert.equal(replayed.billing.credits_consumed, 0);
    assert.equal(replayed.billing.credits_remaining_as_of, 'original_check');
    assert.match(replayed.billing.note, /balance at that original check/);
    assert.equal(batch.data.credits.remaining, 48, 'the fresh check\'s balance, not the replay\'s');
    assert.equal(batch.data.credits.consumed_this_call, 1);
    assert.equal(batch.data.credits.replayed_already_charged, 1);
  } finally { await close(); }
});

test('check_domain: domain_health.score is labelled as a different number from overall_score', async () => {
  const { readFileSync } = await import('node:fs');
  const body = JSON.parse(readFileSync(new URL('./fixtures/contract-v3.2/guest-check-v3.2-acceptance.json', import.meta.url), 'utf8'))['spf-unavailable.test'].response;
  const { client, close } = await connect(() => json(200, body));
  try {
    const { data } = await call(client, 'check_domain', { domain: 'spf-unavailable.test' });
    assert.equal(data.domain_health.score, 80);
    assert.equal(data.sending_recommendation.overall_score, 77);
    assert.match(data.domain_health.score_scope, /different number from sending_recommendation\.overall_score/);
  } finally { await close(); }
});

test('verify_email: a disposable address keeps decision_basis "disposable" (risk policy) and an UNKNOWN is not charged', async () => {
  const { client, close } = await connect((c) => json(200, verdict(c.body.email, 'UNKNOWN', {
    reason_code: 'disposable_domain', decision: 'DO_NOT_SEND', decision_basis: 'disposable',
    risk_flags: { role: false, disposable: true, spam_trap: false, low_quality: null } })));
  try {
    const { data } = await call(client, 'verify_email', { email: 'jane@mailinator.example' });
    assert.equal(data.classification, 'UNKNOWN');
    assert.equal(data.reason_code, 'disposable_domain');
    assert.equal(data.evidence.decision, 'DO_NOT_SEND');
    assert.equal(data.evidence.decision_basis, 'disposable');
    assert.equal(data.risk_flags.disposable, true);
    assert.equal(data.billing.charged, false);
    assert.equal(data.billing.credits_consumed, 0);
  } finally { await close(); }
});
