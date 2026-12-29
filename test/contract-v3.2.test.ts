// Contract v3.2 (POST /guest-check) regression: all 19 real backend responses, display rules R1–R5,
// invariants I1–I6, mail_acceptance states A–D. Offline: no network, no credits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECK_INCOMPLETE_TEXT, SCORE_INCOMPLETE_CAVEAT, PROVISIONAL_CAVEAT, shapeDomainCheck } from '../dist/format.js';
import { call, connect, json } from './helpers.ts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/contract-v3.2/${f}`, import.meta.url), 'utf8'));
const appFixture: Record<string, any> = load('guest-check-mail-acceptance.json');
const acceptance: Record<string, any> = load('guest-check-v3.2-acceptance.json');
const legacySample = JSON.parse(readFileSync(new URL('./fixtures/guest-check-sample.json', import.meta.url), 'utf8'));

const CASES: Record<string, any> = {};
for (const [k, v] of Object.entries(appFixture)) CASES[`fixture:${k}`] = v;
for (const [k, v] of Object.entries(acceptance)) { assert.equal(v.http_status, 200); CASES[`acceptance:${k}`] = v.response; }
const clone = (o: unknown) => JSON.parse(JSON.stringify(o));

// Expected shaping per case: handoff v3.2 §4 (display) + v3.1/v3.2 §5 (MCP).
type Exp = { rule: string; score: number | null; withheld: string | null; status: string; text: RegExp };
const W_NO = { score: null, withheld: 'confirmed_no_mail', status: 'withheld', rule: 'R1', text: /^Does not receive email/ };
const W_INC = { score: null, withheld: 'check_incomplete', status: 'withheld', rule: 'R3', text: new RegExp(`^${CHECK_INCOMPLETE_TEXT}$`) };
const EXPECTED: Record<string, Exp> = {
  'fixture:valid.test': { rule: 'R5', score: 83, withheld: null, status: 'complete', text: /^TEST BEFORE SENDING$/ },
  'fixture:nullmx.test': W_NO,
  'fixture:mixed.test': { rule: 'R5', score: 63, withheld: null, status: 'complete', text: /^DO NOT SEND$/ },
  'fixture:malformed.test': W_INC,
  'fixture:nxdomain.test': W_NO,
  'fixture:nomx-witha.test': { rule: 'R5', score: 52, withheld: null, status: 'complete', text: /^DO NOT SEND$/ },
  'fixture:nomx-none.test': W_NO,
  'fixture:nomx-auth.test': W_NO,
  'fixture:timeout.test': W_INC,
  'fixture:servfail.test': W_INC,
  'fixture:mxloop.test': { rule: 'R5', score: 63, withheld: null, status: 'complete', text: /^DO NOT SEND$/ },
  'acceptance:complete.test': { rule: 'R5', score: 83, withheld: null, status: 'complete', text: /^TEST BEFORE SENDING$/ },
  'acceptance:spf-unavailable.test': { rule: 'R4', score: 77, withheld: null, status: 'incomplete', text: /^TEST BEFORE SENDING \(Score incomplete\)$/ },
  'acceptance:spf-recovered.test': { rule: 'R5', score: 83, withheld: null, status: 'complete', text: /^TEST BEFORE SENDING$/ },
  'acceptance:spf-missing.test': { rule: 'R5', score: 77, withheld: null, status: 'complete', text: /^TEST BEFORE SENDING$/ },
  'acceptance:auth-unavailable.test': { rule: 'R4', score: 63, withheld: null, status: 'incomplete', text: /^DO NOT SEND \(Score incomplete\)$/ },
  'acceptance:mx-unavailable.test': W_INC,
  'acceptance:disposable+spf-unavailable': { rule: 'R2', score: 60, withheld: null, status: 'incomplete', text: /^DO NOT SEND: disposable .*Risk policy, not a delivery failure\.$/ },
  'acceptance:nullmx.test': W_NO,
};

const domainOf = (body: any) => String(body.email).split('@').pop()!;

test('contract v3.2: all 19 supplied backend responses are covered', () => {
  assert.equal(Object.keys(appFixture).length, 11);
  assert.equal(Object.keys(acceptance).length, 8);
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
});

for (const [name, body] of Object.entries(CASES)) {
  test(`contract v3.2 ${name}: ${EXPECTED[name]!.rule}`, () => {
    const exp = EXPECTED[name]!;
    const before = clone(body);
    const d: any = shapeDomainCheck(body, domainOf(body), String(body.email).includes('@'));
    const r = d.sending_recommendation;
    assert.deepEqual(body, before, 'the input response is not modified');

    // Rule, headline, score.
    assert.equal(r.rule, exp.rule);
    assert.match(r.status_text, exp.text);
    assert.equal(r.overall_score, exp.score);
    assert.equal(r.score_withheld_reason, exp.withheld);
    assert.equal(r.score_status, exp.status);

    // I2: raw fields exactly as received.
    assert.equal(r.decision, body.decision);
    assert.equal(r.decision_basis, body.decision_basis);
    assert.equal(r.decision_provisional, body.decision_provisional);
    assert.equal(r.score_applicable, body.score_applicable);
    assert.equal(r.score_complete, body.score_complete);
    assert.deepEqual(r.score_range, body.score_range);
    assert.deepEqual(r.score_unavailable, body.score_unavailable);
    assert.equal(r.risk_level, body.status);
    assert.equal(r.bounce_risk, body.bounceRisk);

    // Mail-acceptance evidence passed through.
    const ma = body.mail_acceptance;
    assert.equal(d.mail_routing.state, 'reported');
    for (const k of ['verdict', 'retryable', 'dns_status', 'basis', 'checked_at', 'cached'] as const) assert.equal(d.mail_routing[k], ma[k], k);
    assert.equal(d.mail_routing.mailbox_checked, false);
    assert.deepEqual(d.mail_routing.mx_records, ma.mx_records);

    // I1/I6: never permission to send; a withheld number always has its reason.
    assert.equal(r.permission_to_send, false);
    if (r.overall_score === null) assert.ok(r.score_withheld_reason);
    if (d.domain_health.score === null) assert.equal(d.domain_health.score_withheld_reason, r.score_withheld_reason);
    if (exp.withheld) assert.equal(d.domain_health.score, null, 'no number anywhere for R1/R3');
    else assert.equal(d.domain_health.score, body.addons.find((a: any) => a.key === 'domainIntelligence').score);
    if (body.score_complete === false) {
      assert.doesNotMatch(r.status_text, /SAFE/);
      if (body.score_range.max !== body.score_range.min) assert.notEqual(r.overall_score, body.score_range.max, 'never the optimistic bound');
    }

    // Provisional: retry plan and caveat; otherwise neither.
    if (body.decision_provisional === true) {
      assert.deepEqual(r.retry.backoff_minutes, [1, 5, 15]);
      assert.equal(r.retry.max_attempts, 3);
      assert.ok(d.caveats.includes(PROVISIONAL_CAVEAT));
      assert.match(d.mail_routing.status_text, /^Check incomplete — retry later/);
      assert.doesNotMatch(d.mail_routing.status_text, /cannot receive/i);
    } else {
      assert.equal(r.retry, undefined);
      assert.ok(!d.caveats.includes(PROVISIONAL_CAVEAT));
    }
    // Incomplete score caveat exactly when the number is shown as a lower bound.
    assert.equal(d.caveats.some((c: string) => c.startsWith(SCORE_INCOMPLETE_CAVEAT)), exp.status === 'incomplete');
    // "cannot receive email" only for a confirmed verdict "no".
    const all = JSON.stringify(d);
    if (ma.verdict !== 'no') assert.doesNotMatch(all, /cannot receive email|Does not receive email/i);
    // A score-based DO NOT SEND on maybe/unknown routing is labelled as not confirmed negative evidence.
    if (exp.rule === 'R5' && body.decision === 'DO NOT SEND') assert.ok(d.caveats.some((c: string) => c.includes('comes from the score')));
  });
}

test('contract v3.2: SPF/DMARC/DKIM lookups that did not complete are not reported as missing', () => {
  const spf: any = shapeDomainCheck(acceptance['spf-unavailable.test'].response, 'spf-unavailable.test', false);
  assert.deepEqual([spf.dns.spf.status, spf.dns.spf.found], ['unavailable', null]);
  assert.equal(spf.dns.dmarc.status, 'found');
  assert.match(spf.caveats.find((c: string) => c.startsWith(SCORE_INCOMPLETE_CAVEAT)), /did not complete: SPF\.$/);
  const auth: any = shapeDomainCheck(acceptance['auth-unavailable.test'].response, 'auth-unavailable.test', false);
  assert.deepEqual([auth.dns.spf.status, auth.dns.dmarc.status, auth.dns.dkim.status], ['unavailable', 'unavailable', 'unavailable']);
  assert.match(auth.caveats.find((c: string) => c.startsWith(SCORE_INCOMPLETE_CAVEAT)), /SPF, DMARC, DKIM\.$/);
  const missing: any = shapeDomainCheck(acceptance['spf-missing.test'].response, 'spf-missing.test', false);
  assert.deepEqual([missing.dns.spf.status, missing.dns.spf.found], ['none', false]);
});

test('contract v3.2 R2/I4: disposable + provisional keeps DO NOT SEND (policy) and shows the DNS line as incomplete', () => {
  const body = clone(appFixture['timeout.test']);
  body.email = 'jane@mailinator.timeout.test';
  body.decision_basis = 'disposable';
  body.addons.find((a: any) => a.key === 'listRisk').details.disposable = true;
  const d: any = shapeDomainCheck(body, 'mailinator.timeout.test', true);
  const r = d.sending_recommendation;
  assert.equal(r.rule, 'R2');
  assert.match(r.status_text, /^DO NOT SEND: disposable/);
  assert.equal(r.decision, 'DO NOT SEND');
  assert.equal(r.overall_score, null);
  assert.equal(r.score_withheld_reason, 'check_incomplete');
  assert.ok(d.caveats.some((c: string) => c.startsWith(`DNS: ${CHECK_INCOMPLETE_TEXT}`)));
  assert.ok(r.retry);
  assert.equal(d.risk_indicators.disposable_domain, true);
});

test('contract §6a state A: an older response without the new fields is passed through, never inferred complete', () => {
  const d: any = shapeDomainCheck(legacySample, 'example.com', false);
  const r = d.sending_recommendation;
  assert.equal(d.mail_routing, null);
  assert.equal(r.rule, 'R5');
  assert.equal(r.score_status, 'not_reported');
  for (const k of ['decision_basis', 'decision_provisional', 'score_applicable', 'score_complete', 'score_range', 'score_unavailable', 'score_withheld_reason']) assert.equal(r[k], null, k);
  assert.equal(r.overall_score, 77);
  assert.equal(d.dns.spf.status, 'found');
  assert.equal(d.dns.dmarc.status, 'found');
});

test('contract §6a states C and D: an unrecognised or malformed mail_acceptance is "cannot determine", never positive', () => {
  const base = appFixture['valid.test'];
  const variants: Array<[string, unknown, string]> = [
    ['null', null, 'invalid'], ['array', [], 'invalid'], ['schema 2', { ...base.mail_acceptance, schema: 2 }, 'invalid'],
    ['verdict missing', { ...base.mail_acceptance, verdict: undefined }, 'invalid'],
    ['retryable string', { ...base.mail_acceptance, retryable: 'false' }, 'invalid'],
    ['verdict YES', { ...base.mail_acceptance, verdict: 'YES' }, 'unrecognised_verdict'],
    ['verdict perhaps', { ...base.mail_acceptance, verdict: 'perhaps' }, 'unrecognised_verdict'],
  ];
  for (const [label, value, state] of variants) {
    const body = clone(base);
    body.mail_acceptance = value;
    const d: any = shapeDomainCheck(body, 'valid.test', false);
    assert.equal(d.mail_routing.state, state, label);
    assert.equal(d.mail_routing.verdict, 'unknown', label);
    assert.match(d.mail_routing.status_text, /Cannot determine/, label);
    assert.ok(d.caveats.some((c: string) => c.includes('not recognised')), label);
    assert.equal(d.sending_recommendation.permission_to_send, false);
  }
  // The top-level key wins even when null; details.mailAcceptance is read only when it is absent.
  const onlyDetails = clone(base);
  delete onlyDetails.mail_acceptance;
  assert.equal((shapeDomainCheck(onlyDetails, 'valid.test', false) as any).mail_routing.verdict, 'yes');
});

test('contract v3.1 R1 fallback: verdict "no" without score_applicable still withholds the score', () => {
  const body = clone(appFixture['nullmx.test']);
  delete body.score_applicable;
  const r: any = (shapeDomainCheck(body, 'nullmx.test', false) as any).sending_recommendation;
  assert.equal(r.score_applicable, null);
  assert.equal(r.overall_score, null);
  assert.equal(r.score_withheld_reason, 'confirmed_no_mail');
});

test('check_domain tool: a provisional backend answer reaches the agent as "Check incomplete — retry later"', async () => {
  const { client, close } = await connect(() => json(200, appFixture['servfail.test']));
  try {
    const { res, data, text } = await call(client, 'check_domain', { domain: 'servfail.test' });
    assert.equal(res.isError, undefined);
    assert.equal(data.sending_recommendation.status_text, CHECK_INCOMPLETE_TEXT);
    assert.equal(data.sending_recommendation.decision, 'DO NOT SEND', 'raw decision unchanged');
    assert.equal(data.sending_recommendation.overall_score, null);
    assert.equal(data.mail_routing.retryable, true);
    assert.match(text, /Check incomplete — retry later/);
  } finally { await close(); }
});

test('check_domain tool description explains provisional, withheld and incomplete scores', async () => {
  const { client, close } = await connect(() => json(200, legacySample));
  try {
    const { tools } = await client.listTools();
    const d = tools.find((t: any) => t.name === 'check_domain')!.description!;
    for (const s of ['Check incomplete — retry later', 'decision_provisional', 'score_applicable', 'lower bound', 'never permission to send', 'per IP address'])
      assert.ok(d.includes(s), s);
  } finally { await close(); }
});
