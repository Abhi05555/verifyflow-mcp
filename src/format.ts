// Shapes API responses into tool results. Field meanings follow the live contract
// (VerifyFlow API documentation): billed = SAFE, CATCH_ALL, DEAD; UNKNOWN is never billed.
// Whether a given result was charged is always taken from the server's `charged` field.

import { scrubVerification, dropProbeIpKeys } from './redact.js';
import type { EmailOutcome } from './verify.js';

export const CLASSIFICATION_MEANING: Record<string, string> = {
  SAFE: 'The mailbox accepted the address and a control address on the same mail server was rejected: deliverable at the time of the check. Not a guarantee of delivery or inbox placement.',
  CATCH_ALL: 'The domain accepts mail for any address, so this mailbox cannot be confirmed. Send with caution.',
  UNKNOWN: 'No conclusive answer (temporary error, timeout, block, or a disposable / spam-trap pattern that is never probed). Not charged.',
  DEAD: 'The address or its domain does not accept mail. Do not send.',
  // Older result schema, still possible for some accounts (per the API documentation).
  PROTECTED: 'Older schema: the mail provider prevents mailbox-level checks, so the result is inconclusive.',
  RISKY: 'Older schema: the address was accepted but shows risk signals.',
};

const pick = (o: Record<string, unknown>, keys: string[]) => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
};

export interface VerificationResult {
  email: string;
  classification: string;
  classification_meaning: string;
  valid: boolean | null;
  reason: string | null;
  reason_code: string | null;
  risk_flags: Record<string, unknown> | null;
  evidence?: Record<string, unknown>;
  billing: {
    charged: boolean;
    credits_consumed: number;
    credits_remaining: number | null;
    idempotent_replay: boolean;
    /** Where a replayed result came from: this MCP session's cache (no API call) or the API's idempotency store. */
    replay_source?: 'session_cache' | 'api';
    /** On a replay, credits_remaining is the balance at the original check, not the current balance. */
    credits_remaining_as_of?: 'original_check';
    note?: string;
  };
  checked_at: string | null;
  request_id: string | null;
  idempotency_key: string;
}

export function shapeVerification(rawBody: Record<string, unknown>, idempotencyKey: string, includeEvidence: boolean): VerificationResult {
  const b = scrubVerification(rawBody) as Record<string, unknown>;
  const bucket = typeof b.final_bucket === 'string' ? b.final_bucket : 'UNKNOWN';
  const replay = b.idempotent_replay === true;
  const charged = b.charged === true;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const out: VerificationResult = {
    email: str(b.email) ?? '',
    classification: bucket,
    classification_meaning: CLASSIFICATION_MEANING[bucket] ?? 'Classification not recognised by this client version.',
    valid: typeof b.valid === 'boolean' ? b.valid : null,
    reason: str(b.reason),
    reason_code: str(b.reason_code),
    risk_flags: b.risk_flags && typeof b.risk_flags === 'object' ? (b.risk_flags as Record<string, unknown>) : null,
    billing: {
      charged,
      // A replay returns the original result; its charge (if any) happened on the original request.
      credits_consumed: charged && !replay ? 1 : 0,
      credits_remaining: typeof b.credits_remaining === 'number' ? b.credits_remaining : null,
      idempotent_replay: replay,
      ...(replay
        ? b.replay_source === 'session_cache'
          ? { replay_source: 'session_cache' as const, credits_remaining_as_of: 'original_check' as const,
              note: 'Cached result from earlier in this session; no API call, no new check and no new charge. credits_remaining is the balance at that original check.' }
          : { replay_source: 'api' as const, credits_remaining_as_of: 'original_check' as const,
              note: 'Replayed by VerifyFlow from an earlier request with the same idempotency key; no new check and no new charge. credits_remaining is the balance at that original check.' }
        : {}),
    },
    checked_at: str(b.checked_at),
    request_id: str(b.request_id),
    idempotency_key: idempotencyKey,
  };
  if (includeEvidence) {
    // decision_basis: "disposable" marks DO_NOT_SEND as a risk policy, not a delivery verdict.
    out.evidence = pick(b, ['provider', 'catchall', 'health_score', 'confidence', 'decision', 'decision_basis', 'explanation',
      'is_role_address', 'is_spam_trap', 'is_trap', 'trap_reason', 'ai_status', 'plausibility_verdict',
      'plausibility_confidence', 'control_evidence', 'legacy_bucket', 'category_label', 'status', 'details']);
  }
  return out;
}

export function shapeOutcomeError(o: Extract<EmailOutcome, { status: 'error' }>) {
  return {
    email: o.email,
    status: 'error' as const,
    error: o.error,
    // null when the charge state is unknown: an uncertain charge is never reported as 0.
    credits_consumed: o.error.charge_state === 'unknown' ? null : 0,
    idempotency_key: o.idempotency_key,
    ...(o.error.charge_state === 'unknown'
      ? { note: 'An attempt may have completed (and been charged) on the server. Retrying with the same idempotency key within 30 days returns that result without a second charge.' }
      : {}),
  };
}

// ── check_domain ──────────────────────────────────────────────────────────────

type Addon = { key?: unknown; score?: unknown; status?: unknown; summary?: unknown; details?: unknown; recommendations?: unknown };

const findAddon = (body: Record<string, unknown>, key: string): Addon | null => {
  const list = Array.isArray(body.addons) ? (body.addons as Addon[]) : [];
  return list.find((a) => a && a.key === key) ?? null;
};
const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStrOrNull = (v: unknown) => (typeof v === 'string' && v ? v : null);
const asStrArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// ── Contract v3.2 (POST /guest-check) ─────────────────────────────────────────
// Field meanings: VerifyFlow backend mail_acceptance contract v3.2. The raw `decision` is never changed.
// A shaped number that is withheld always comes with its reason. A provisional result, or an incomplete
// score, is never permission to send. Absent fields (older backends) are reported as null, never inferred.

export const CHECK_INCOMPLETE_TEXT = 'Check incomplete — retry later';
export const SCORE_INCOMPLETE_TEXT = 'Score incomplete';
export const SCORE_INCOMPLETE_CAVEAT = 'Score incomplete: some DNS lookups did not complete. The score is a lower bound; this is not permission to send.';
export const PROVISIONAL_CAVEAT = 'Check incomplete: the mail-routing DNS lookup did not complete, so the recommendation is provisional. It is not final and is not permission to send. Retry later (suggested backoff 1, 5 and 15 minutes, at most 3 attempts); until then treat the domain as unknown, never as unable to receive email.';
const RETRY_PLAN = { recommended: true, backoff_minutes: [1, 5, 15], max_attempts: 3,
  after_max_attempts: 'Keep the domain as unknown (check incomplete). Never treat it as unable to receive email.' };

const VERDICTS = new Set(['yes', 'no', 'maybe', 'unknown']);
const NO_MAIL_REASON: Record<string, string> = {
  null_mx: 'the domain publishes a null MX (it declares that it accepts no email)',
  nxdomain: 'the domain does not exist (NXDOMAIN)',
  no_mx_no_address: 'the domain has no mail server and no address record',
};

type MailState =
  | { state: 'absent' }
  | { state: 'invalid'; why: string }
  | { state: 'unrecognised_verdict' }
  | { state: 'valid'; ma: Record<string, unknown> };

/** Contract §6a: decide the state of mail_acceptance first (top-level key wins, even when null). */
function mailAcceptanceState(body: Record<string, unknown>, di: Addon | null): MailState {
  let v: unknown;
  if (Object.prototype.hasOwnProperty.call(body, 'mail_acceptance')) v = body.mail_acceptance;
  else {
    const dd = asObj(di?.details);
    if (!Object.prototype.hasOwnProperty.call(dd, 'mailAcceptance')) return { state: 'absent' };
    v = dd.mailAcceptance;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { state: 'invalid', why: 'not an object' };
  const o = v as Record<string, unknown>;
  if (o.schema !== 1) return { state: 'invalid', why: 'unsupported schema' };
  if (typeof o.verdict !== 'string') return { state: 'invalid', why: 'verdict missing' };
  if (typeof o.retryable !== 'boolean' || typeof o.dns_status !== 'string' || typeof o.basis !== 'string') return { state: 'invalid', why: 'incomplete object' };
  if (!VERDICTS.has(o.verdict)) return { state: 'unrecognised_verdict' };
  return { state: 'valid', ma: o };
}

function mailRoutingText(ma: Record<string, unknown>): string {
  const verdict = ma.verdict as string;
  const basis = ma.basis as string;
  if (verdict === 'yes') return 'Domain accepts email (MX published). Mailbox not checked.';
  if (verdict === 'no') return `Domain cannot receive email: ${NO_MAIL_REASON[basis] ?? 'confirmed by DNS'}.`;
  if (verdict === 'maybe') return 'No MX record; mail may reach the domain\'s address record. Not confirmed.';
  if (ma.retryable === true) return `${CHECK_INCOMPLETE_TEXT}: the DNS lookup did not finish.`;
  if (basis === 'null_mx_with_mx' || basis === 'invalid_mx') return 'Mail-server records conflict or are invalid. Cannot determine.';
  if (basis === 'invalid_domain') return 'Not a valid domain. Cannot determine mail routing.';
  return 'Cannot determine mail routing.';
}

function shapeMailRouting(st: MailState) {
  if (st.state === 'absent') return null;
  if (st.state !== 'valid') {
    return { state: st.state, verdict: 'unknown', retryable: false, dns_status: null, basis: null,
      status_text: 'Mail-routing result incomplete or not recognised. Cannot determine.',
      note: 'The server sent a mail_acceptance value this client does not recognise. Treat the domain as unknown: never as able or unable to receive email. Do not retry in a loop.' };
  }
  const ma = st.ma;
  const fb = asObj(ma.fallback);
  const mx = Array.isArray(ma.mx_records)
    ? ma.mx_records.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
        .map((r) => ({ exchange: asStrOrNull(r.exchange), priority: typeof r.priority === 'number' ? r.priority : null }))
    : [];
  return {
    state: 'reported',
    verdict: ma.verdict as string,
    retryable: ma.retryable as boolean,
    dns_status: ma.dns_status as string,
    basis: ma.basis as string,
    status_text: mailRoutingText(ma),
    mx_records: mx,
    address_fallback: asStrOrNull(fb.status),
    lookup_error: asStrOrNull(ma.lookup_error),
    checked_at: asStrOrNull(ma.checked_at),
    cached: typeof ma.cached === 'boolean' ? ma.cached : null,
    // Always false on this endpoint: a domain check never proves that a mailbox exists.
    mailbox_checked: false,
  };
}

const asBoolOrNull = (v: unknown) => (typeof v === 'boolean' ? v : null);
function asRange(v: unknown): { min: number; max: number } | null {
  const o = asObj(v);
  return typeof o.min === 'number' && typeof o.max === 'number' ? { min: o.min, max: o.max } : null;
}

export function shapeDomainCheck(rawBody: Record<string, unknown>, domain: string, emailGiven: boolean) {
  const body = dropProbeIpKeys(rawBody) as Record<string, unknown>;
  const di = findAddon(body, 'domainIntelligence');
  const bl = findAddon(body, 'blacklistMonitor');
  const lr = findAddon(body, 'listRisk');
  const dd = asObj(di?.details);
  // A legacy null MX is reported as "" in mxRecords; it is not a mail server.
  const mx = asStrArr(dd.mxRecords).filter((h) => h !== '');
  const spf = asStrOrNull(dd.spf);
  const dmarc = asStrOrNull(dd.dmarc);
  const dkim = asStrOrNull(dd.dkim);
  const dmarcPolicy = dmarc ? (/(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\b/i.exec(dmarc)?.[1]?.toLowerCase() ?? null) : null;
  // v3.2 per-input evidence: found | none (confirmed missing) | unavailable (lookup did not complete).
  const evidence = asObj(dd.scoreEvidence);
  const ev = (k: string) => (typeof evidence[k] === 'string' ? (evidence[k] as string) : null);

  const blDetails = asObj(bl?.details);
  const blChecked = Array.isArray(blDetails.listedOn);
  const blacklist = blChecked
    ? {
        checked: true,
        heuristic: true,
        listed_on: asStrArr(blDetails.listedOn),
        lists_checked: asStrArr(blDetails.checked),
        note: 'Heuristic: the checked IP is inferred from DNS and may not be the address your mail is actually sent from.',
      }
    : {
        checked: false,
        heuristic: true,
        listed_on: null,
        note: 'Not checked: the free domain check does not run a blacklist lookup because no sending IP is supplied.',
      };

  // ── Recommendation rules R1–R5 (first match wins) ──
  const mailState = mailAcceptanceState(body, di);
  const mailRouting = shapeMailRouting(mailState);
  const decision = asStrOrNull(body.decision);
  const decisionBasis = asStrOrNull(body.decision_basis);
  const provisional = asBoolOrNull(body.decision_provisional);
  const scoreApplicable = asBoolOrNull(body.score_applicable);
  const scoreComplete = asBoolOrNull(body.score_complete);
  const scoreRange = asRange(body.score_range);
  const scoreUnavailable = Array.isArray(body.score_unavailable) ? asStrArr(body.score_unavailable) : null;
  const verdict = mailRouting?.verdict ?? null;
  const rawScore = typeof body.score === 'number' ? body.score : null;

  // R1: confirmed no mail. Older backend without score_applicable: a valid verdict "no".
  const noMail = scoreApplicable === false || (scoreApplicable === null && mailState.state === 'valid' && verdict === 'no');
  const disposable = decisionBasis === 'disposable';
  const incompleteRouting = provisional === true;
  const withheldReason = noMail ? 'confirmed_no_mail' as const : incompleteRouting ? 'check_incomplete' as const : null;
  const scoreStatus = withheldReason ? 'withheld' as const
    : scoreComplete === false ? 'incomplete' as const
    : scoreComplete === true ? 'complete' as const
    : 'not_reported' as const;
  const rule = noMail ? 'R1' : disposable ? 'R2' : incompleteRouting ? 'R3' : scoreComplete === false ? 'R4' : 'R5';
  const unavailableNames = (scoreUnavailable ?? []).map((k) => k.toUpperCase()).join(', ');

  let statusText: string;
  if (rule === 'R1') statusText = `Does not receive email${mailRouting?.state === 'reported' && mailRouting.verdict === 'no' ? `: ${NO_MAIL_REASON[mailRouting.basis] ?? 'confirmed by DNS'}` : ''}. Remove the domain from sending lists.`;
  else if (rule === 'R2') statusText = 'DO NOT SEND: disposable (temporary) email domain. Risk policy, not a delivery failure.';
  else if (rule === 'R3') statusText = CHECK_INCOMPLETE_TEXT;
  else if (rule === 'R4') statusText = `${decision ?? 'No recommendation'} (${SCORE_INCOMPLETE_TEXT})`;
  else statusText = decision ?? 'No recommendation';

  const caveats: string[] = [];
  if (rule === 'R3') caveats.push(PROVISIONAL_CAVEAT);
  if (rule === 'R2' && incompleteRouting) caveats.push(`DNS: ${CHECK_INCOMPLETE_TEXT}. The disposable-domain policy stands regardless of the DNS result.`);
  if (scoreComplete === false && !withheldReason) {
    caveats.push(SCORE_INCOMPLETE_CAVEAT + (unavailableNames ? ` Lookups that did not complete: ${unavailableNames}.` : ''));
  }
  if (rule === 'R1') caveats.push('Confirmed by DNS: this domain does not accept email. The score is withheld because it is not a sending signal. A paid check of an address here would return DEAD and cost 1 credit.');
  if (!withheldReason && decision === 'DO NOT SEND' && decisionBasis === 'score' && (verdict === 'maybe' || verdict === 'unknown')) {
    caveats.push('DO NOT SEND here comes from the score, not from DNS evidence that the domain rejects email. Mail routing could not be confirmed; verify individual addresses before deciding.');
  }
  if (mailState.state === 'invalid' || mailState.state === 'unrecognised_verdict') {
    caveats.push('The mail-routing result was not recognised by this client version. Treat the domain as unknown; do not suppress it and do not treat it as safe.');
  }
  if (!withheldReason && !blChecked && typeof bl?.score === 'number') {
    caveats.push(`overall_score is the average of three checks and includes the skipped blacklist check at a fixed ${bl.score}/100, so it can never exceed about 83 and a domain-only check cannot reach SAFE TO SEND. It reflects DNS setup only, not mailbox existence.`);
  }
  if (!dkim && ev('dkim') !== 'unavailable') caveats.push('DKIM is inconclusive: only the "default" selector is checked, and most senders use other selectors.');

  const lrd = asObj(lr?.details);
  const healthScore = di && typeof di.score === 'number' ? di.score : null;
  // found | none (confirmed missing) | unavailable (lookup did not complete) | null (older backend: not reported).
  const authStatus = (k: string, present: boolean) => (present ? 'found' : ev(k) === 'unavailable' ? 'unavailable' : ev(k) === 'none' ? 'none' : null);
  const authFound = (k: string, present: boolean) => (present ? true : ev(k) === 'unavailable' ? null : false);

  return {
    domain,
    domain_health: di
      ? {
          score: withheldReason ? null : healthScore,
          ...(withheldReason ? { score_withheld_reason: withheldReason } : {}),
          score_status: scoreStatus,
          score_scope: 'Domain Intelligence sub-score (DNS records only). It is a different number from sending_recommendation.overall_score, which averages three checks.',
          status: asStrOrNull(di.status), summary: asStrOrNull(di.summary),
          // Known limitation of the free check: DKIM is looked up only at the "default" selector and a
          // miss costs 20 points, so domains that use other selectors are scored too low.
          score_reliability: 'limited',
          score_note: withheldReason
            ? (withheldReason === 'confirmed_no_mail' ? 'Withheld: the domain does not receive email, so the score is not a sending signal.' : `Withheld: ${CHECK_INCOMPLETE_TEXT}.`)
            : scoreComplete === false
              ? `${SCORE_INCOMPLETE_TEXT}: some lookups did not complete, so the score is a lower bound.`
              : dkim
                ? 'Score is indicative only: the free check looks for DKIM at one selector and does not check blacklists.'
                : 'Score is potentially understated by up to 20 points: it deducts for DKIM, but only the "default" selector was checked.',
        }
      : null,
    mail_routing: mailRouting,
    dns: {
      mx: { found: mx.length > 0, records: mx },
      spf: { found: authFound('spf', !!spf), record: spf, status: authStatus('spf', !!spf) },
      dmarc: { found: authFound('dmarc', !!dmarc), record: dmarc, policy: dmarcPolicy, status: authStatus('dmarc', !!dmarc) },
      // Only the "default" selector is queried, so absence there proves nothing.
      dkim: dkim
        ? { status: 'found', found: true, record: dkim, selector_checked: 'default' }
        : ev('dkim') === 'unavailable'
          ? { status: 'unavailable', found: null, record: null, selector_checked: 'default',
              note: 'The DKIM lookup did not complete. Retry later.' }
          : { status: 'inconclusive', found: null, record: null, selector_checked: 'default',
              note: 'No DKIM key at the "default" selector. Other selectors were not checked, so DKIM may still be configured.' },
    },
    recommendations: asStrArr(di?.recommendations),
    risk_indicators: {
      free_email_provider: typeof lrd.freeProvider === 'boolean' ? lrd.freeProvider : null,
      disposable_domain: typeof lrd.disposable === 'boolean' ? lrd.disposable : null,
      // Role/personalisation signals describe an address, so they are reported only when one was given.
      ...(emailGiven ? {
        role_based_address: typeof lrd.roleBased === 'boolean' ? lrd.roleBased : null,
        list_risk_score: typeof lr?.score === 'number' ? lr.score : null,
      } : {}),
    },
    blacklist,
    sending_recommendation: {
      // Exactly as received (never rewritten).
      decision,
      decision_basis: decisionBasis,
      decision_provisional: provisional,
      score_applicable: scoreApplicable,
      score_complete: scoreComplete,
      score_range: scoreRange,
      score_unavailable: scoreUnavailable,
      // Shaped for agents.
      status_text: statusText,
      rule,
      permission_to_send: false,
      overall_score: withheldReason ? null : rawScore,
      score_withheld_reason: withheldReason,
      score_status: scoreStatus,
      ...(incompleteRouting ? { retry: RETRY_PLAN } : {}),
      risk_level: asStrOrNull(body.status),
      bounce_risk: asStrOrNull(body.bounceRisk),
      reliability: 'limited',
      note: 'Based on DNS only: no mailbox was checked, so this is never permission to send. ' +
        (withheldReason ? 'overall_score is withheld; see score_withheld_reason. '
          : scoreComplete === false ? 'overall_score is a lower bound (score_range.min); never decide from score_range.max. '
          : 'overall_score averages in a blacklist check that is not run and the DKIM limitation above, so treat it as a rough guide. ') +
        'Verify individual addresses with verify_email before sending.',
    },
    caveats,
    source: 'VerifyFlow free domain check (DNS only). No mailbox-level SMTP check was made and no credits were used. Use verify_email to check a specific address.',
  };
}
