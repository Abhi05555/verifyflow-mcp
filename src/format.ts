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
          ? { replay_source: 'session_cache' as const, note: 'Cached result from earlier in this session; no API call, no new check and no new charge.' }
          : { replay_source: 'api' as const, note: 'Replayed by VerifyFlow from an earlier request with the same idempotency key; no new check and no new charge.' }
        : {}),
    },
    checked_at: str(b.checked_at),
    request_id: str(b.request_id),
    idempotency_key: idempotencyKey,
  };
  if (includeEvidence) {
    out.evidence = pick(b, ['provider', 'catchall', 'health_score', 'confidence', 'decision', 'explanation',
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

export function shapeDomainCheck(rawBody: Record<string, unknown>, domain: string, emailGiven: boolean) {
  const body = dropProbeIpKeys(rawBody) as Record<string, unknown>;
  const di = findAddon(body, 'domainIntelligence');
  const bl = findAddon(body, 'blacklistMonitor');
  const lr = findAddon(body, 'listRisk');
  const dd = asObj(di?.details);
  const mx = asStrArr(dd.mxRecords);
  const spf = asStrOrNull(dd.spf);
  const dmarc = asStrOrNull(dd.dmarc);
  const dkim = asStrOrNull(dd.dkim);
  const dmarcPolicy = dmarc ? (/(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\b/i.exec(dmarc)?.[1]?.toLowerCase() ?? null) : null;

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

  const lrd = asObj(lr?.details);
  const overall = typeof body.score === 'number' ? body.score : null;
  const caveats: string[] = [];
  if (!blChecked && typeof bl?.score === 'number') {
    caveats.push(`overall_score is the average of three checks and includes the skipped blacklist check at a fixed ${bl.score}/100, so it can never exceed about 83 and a domain-only check cannot return "SAFE TO SEND". Use domain_health.score for DNS authentication strength.`);
  }
  if (!dkim) caveats.push('DKIM is inconclusive: only the "default" selector is checked, and most senders use other selectors.');

  return {
    domain,
    domain_health: di
      ? {
          score: typeof di.score === 'number' ? di.score : null, status: asStrOrNull(di.status), summary: asStrOrNull(di.summary),
          // Known limitation of the free check: DKIM is looked up only at the "default" selector and a
          // miss costs 20 points, so domains that use other selectors are scored too low.
          score_reliability: 'limited',
          score_note: dkim
            ? 'Score is indicative only: the free check looks for DKIM at one selector and does not check blacklists.'
            : 'Score is potentially understated by up to 20 points: it deducts for DKIM, but only the "default" selector was checked.',
        }
      : null,
    dns: {
      mx: { found: mx.length > 0, records: mx },
      spf: { found: !!spf, record: spf },
      dmarc: { found: !!dmarc, record: dmarc, policy: dmarcPolicy },
      // Only the "default" selector is queried, so absence there proves nothing.
      dkim: dkim
        ? { status: 'found', found: true, record: dkim, selector_checked: 'default' }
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
      decision: asStrOrNull(body.decision),
      overall_score: overall,
      risk_level: asStrOrNull(body.status),
      bounce_risk: asStrOrNull(body.bounceRisk),
      reliability: 'limited',
      note: 'Based on DNS only. overall_score averages in a blacklist check that is not run and the DKIM limitation above, so treat it as a rough guide; verify individual addresses with verify_email.',
    },
    caveats,
    source: 'VerifyFlow free domain check (DNS only). No mailbox-level SMTP check was made and no credits were used. Use verify_email to check a specific address.',
  };
}
