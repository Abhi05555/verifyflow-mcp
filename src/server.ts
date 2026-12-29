import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { CancelledError, VerifyFlowApi } from './api.js';
import { MAX_TIME_BUDGET_SECONDS, MIN_TIME_BUDGET_SECONDS } from './config.js';
import type { Config } from './config.js';
import { shapeDomainCheck, shapeOutcomeError, shapeVerification } from './format.js';
import { redactSecretsDeep } from './redact.js';
import {
  BATCH_ID_RE, BudgetExceededError, RateLimiter, ResultCache, Semaphore, batchKey, canonicalEmail, dayKey, dedupeKey, newBatchId, newSingleKey, utcDate,
  realSleep, runBatch, verifyWithRetry, type Pacing, type Sleep,
} from './verify.js';

export const SERVER_NAME = 'verifyflow';
export const SERVER_VERSION = '0.1.2';
export const MAX_BATCH = 100;

const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export interface Deps {
  config: Config;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: Sleep;
  now?: () => number;
}

/** Shared per process: every tool call and every connection draws on one rate limit and one concurrency pool. */
export interface Shared {
  api: VerifyFlowApi; pacing: Pacing; config: Config;
  /** Paces free domain checks; the server's per-IP limits are shared with everything on this IP. */
  domainLimiter: RateLimiter;
  /** After a daily-limit answer, no further free check is sent before this time (ms). */
  guest: { blockedUntil: number };
}

export function createShared(deps: Deps): Shared {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const { config } = deps;
  return {
    config,
    domainLimiter: new RateLimiter(config.domainChecksPerMinute, now, sleep),
    guest: { blockedUntil: 0 },
    api: new VerifyFlowApi({ apiUrl: config.apiUrl, apiKey: config.apiKey, requestTimeoutMs: config.requestTimeoutMs, fetch: deps.fetch }),
    pacing: {
      cache: new ResultCache(),
      limiter: new RateLimiter(config.maxPerMinute, now, sleep),
      semaphore: new Semaphore(config.maxConcurrency),
      sleep, now, perEmailDeadlineMs: config.perEmailDeadlineMs,
    },
  };
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
// Every tool result passes through here: a final pass removes any credential, wherever it came from.
const ok = (raw: Record<string, unknown>) => {
  const structured = redactSecretsDeep(raw);
  return { content: [{ type: 'text' as const, text: json(structured) }], structuredContent: structured };
};
const fail = (structured: Record<string, unknown>) => ({ ...ok(structured), isError: true });

/** Normalise "Acme.com", "https://acme.com/x", "acme.com." to "acme.com"; null if not a hostname. */
export function normalizeDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (s.startsWith('www.') && s.split('.').length > 2) s = s.slice(4);
  return HOSTNAME_RE.test(s) ? s : null;
}

export function createServer(shared: Shared): McpServer {
  const { api, pacing, config, domainLimiter, guest } = shared;
  const budgetSchema = z.number().int().min(MIN_TIME_BUDGET_SECONDS).max(MAX_TIME_BUDGET_SECONDS).optional()
    .describe(`Seconds this call may run before returning what it has (default ${config.timeBudgetSeconds}). Raise it only if your MCP client allows longer tool calls.`);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool('verify_email', {
    title: 'Verify one email address',
    description:
      'Checks one email address with VerifyFlow and returns its classification: SAFE (mailbox accepted at check time; not a delivery guarantee), CATCH_ALL (domain accepts everything; ' +
      'mailbox unconfirmed), UNKNOWN (inconclusive) or DEAD (do not send), with the reason, risk flags (role, disposable, spam trap, ' +
      'low quality) and credits used. Costs 1 credit for SAFE, CATCH_ALL or DEAD; UNKNOWN is not charged. Errors are not charged ' +
      'unless charge_state is "unknown" (the check may have completed). Repeat checks of the same address on the same UTC day, or with ' +
      'the same idempotency_key within 30 days, return the earlier result without a new charge, so such retries do not charge twice. ' +
      'fresh: true, a new key, or a key older than 30 days starts a new, charged check.',
    inputSchema: z.object({
      email: z.string().min(3).max(320).describe('The email address to verify.'),
      idempotency_key: z.string().regex(IDEMPOTENCY_RE).optional()
        .describe('Optional. Reuse the key from an earlier result to get that result without a second charge, within 30 days of the original check; after that it is a new, charged check. Must not be reused for a different email. Overrides fresh.'),
      fresh: z.boolean().default(false).describe('Force a new check even if this address was already checked today. Default false.'),
      include_evidence: z.boolean().default(true).describe('Include provider, control-check and plausibility evidence. Default true.'),
      time_budget_seconds: budgetSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ email, idempotency_key, fresh, include_evidence, time_budget_seconds }, ctx) => {
    const key = idempotency_key ?? (fresh ? newSingleKey() : dayKey(utcDate(pacing.now()), canonicalEmail(email)));
    const end = pacing.now() + (time_budget_seconds ?? config.timeBudgetSeconds) * 1000;
    try {
      const out = await verifyWithRetry(api, canonicalEmail(email), key, pacing, ctx.mcpReq.signal, { startBy: end, hardDeadline: end });
      if (out.status === 'verified') return ok({ status: 'verified', ...shapeVerification(out.body, key, include_evidence) });
      return fail(shapeOutcomeError(out));
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        return fail({ email, status: 'error', idempotency_key: key, credits_consumed: 0, error: { code: 'time_budget', message: 'The account\'s per-minute limit is in use and no slot freed up within the time budget. Nothing was sent or charged; retry in about a minute.', charge_state: 'not_charged', retry_safe: true } });
      }
      if (e instanceof CancelledError) {
        return fail({ email, status: 'error', idempotency_key: key, credits_consumed: null, error: { code: 'cancelled', message: 'Cancelled. Retry with the same idempotency_key to get the result without a second charge.', charge_state: 'unknown', retry_safe: true } });
      }
      throw e;
    }
  });

  server.registerTool('verify_emails', {
    title: 'Verify a short list of email addresses (up to 100)',
    description:
      `Verifies up to ${MAX_BATCH} email addresses, one API call per address, and returns per-email results, totals per classification ` +
      'and the credits actually used. This is NOT the VerifyFlow bulk engine: for CSV files or lists over 100 addresses, use Bulk ' +
      `Verification in the VerifyFlow app (app.veriflowb2b.com). Runs at most ${config.maxConcurrency} checks at a time and ${config.maxPerMinute} per minute. ` +
      `Each call returns within about ${config.timeBudgetSeconds} seconds (time_budget_seconds) so MCP clients do not time out; addresses not reached are listed ` +
      'as not_attempted (not charged) with time_budget_reached: true. Call again with the same list to continue: addresses already checked are returned free. ' +
      'Duplicates (case-insensitive) are checked once. When resuming, send the addresses spelled as before: a different spelling counts as a new check. Billing: 1 credit per ' +
      'SAFE, CATCH_ALL or DEAD; UNKNOWN is not charged, and errors are not charged unless charge_state is "unknown". Stops early if ' +
      'credits run out or the key is rejected. Retrying does not charge twice for addresses already checked on the same UTC day (by this ' +
      'tool or verify_email) or under the same batch_id within 30 days, including after a timeout. fresh: true, a new day without ' +
      'batch_id, or a batch_id older than 30 days starts new, charged checks.',
    inputSchema: z.object({
      emails: z.array(z.string().min(1).max(320)).min(1).max(MAX_BATCH).describe(`1 to ${MAX_BATCH} email addresses.`),
      batch_id: z.string().regex(BATCH_ID_RE).optional()
        .describe('Optional. Scope replays to this id instead of the UTC day: the same batch_id and address return the first result without a new charge for 30 days after that check; after that they are checked (and charged) again. Letters, digits, "_" and "-", up to 64 characters. Overrides fresh.'),
      fresh: z.boolean().default(false).describe('Force new checks for addresses already checked today. Default false.'),
      include_evidence: z.boolean().default(false).describe('Include per-email evidence (larger output). Default false.'),
      time_budget_seconds: budgetSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ emails, batch_id, fresh, include_evidence, time_budget_seconds }, ctx) => {
    const budgetMs = (time_budget_seconds ?? config.timeBudgetSeconds) * 1000;
    const t0 = pacing.now();
    // Stop starting new checks early enough for in-flight ones to finish inside the budget.
    const budget = { startBy: t0 + Math.max(budgetMs - 15_000, budgetMs / 2), hardDeadline: t0 + budgetMs };
    const batchId = batch_id ?? (fresh ? newBatchId() : null);
    const today = utcDate(pacing.now());
    const keyFor = (email: string) => (batchId ? batchKey(batchId, email) : dayKey(today, email));
    const seen = new Set<string>();
    const items: Array<{ email: string; key: string }> = [];
    let blank = 0;
    for (const raw of emails) {
      const email = canonicalEmail(raw);
      if (!email) { blank++; continue; }
      const dk = dedupeKey(email);
      if (seen.has(dk)) continue;
      seen.add(dk);
      items.push({ email, key: keyFor(email) });
    }
    const duplicates = emails.length - blank - items.length;

    const progressToken = ctx.mcpReq._meta?.progressToken;
    const onProgress = progressToken === undefined ? undefined : (done: number, total: number) =>
      ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: done, total, message: `Verified ${done} of ${total}` } });

    const run = await runBatch(api, items, pacing, { concurrency: config.maxConcurrency, signal: ctx.mcpReq.signal, budget, onProgress });

    const totals: Record<string, number> = { SAFE: 0, CATCH_ALL: 0, UNKNOWN: 0, DEAD: 0, errors: 0, not_attempted: 0 };
    let consumed = 0;
    let replayedCharged = 0;
    let remaining: number | null = null;
    let chargeUnknown = 0;
    const results = run.outcomes.map((o) => {
      if (o.status === 'verified') {
        const r = shapeVerification(o.body, o.idempotency_key, include_evidence);
        totals[r.classification] = (totals[r.classification] ?? 0) + 1;
        consumed += r.billing.credits_consumed;
        if (r.billing.idempotent_replay && r.billing.charged) replayedCharged++;
        // Responses finish out of order; the lowest balance seen is the most recent one. A replay reports
        // the balance at its original check, so it never counts as more recent.
        if (r.billing.credits_remaining !== null && !r.billing.idempotent_replay) remaining = remaining === null ? r.billing.credits_remaining : Math.min(remaining, r.billing.credits_remaining);
        const { idempotency_key: _k, request_id: _r, ...rest } = r;
        return { status: 'verified' as const, ...rest };
      }
      if (o.status === 'error') {
        totals.errors!++;
        if (o.error.charge_state === 'unknown') chargeUnknown++;
        const { idempotency_key: _k, ...rest } = shapeOutcomeError(o);
        return rest;
      }
      totals.not_attempted!++;
      return { email: o.email, status: 'not_attempted' as const, reason: o.reason, credits_consumed: 0 };
    });

    const structured: Record<string, unknown> = {
      mode: 'Per-email API verification (not the VerifyFlow bulk engine).',
      batch_id: batchId,
      replay_scope: batchId ? `batch_id ${batchId}` : `UTC day ${today}`,
      requested: emails.length,
      unique_emails: items.length,
      duplicates_skipped: duplicates,
      blank_entries_skipped: blank,
      totals,
      credits: {
        consumed_this_call: consumed,
        replayed_already_charged: replayedCharged,
        remaining: remaining,
        ...(chargeUnknown ? { charge_state_unknown: chargeUnknown } : {}),
        note: 'consumed_this_call counts only new charges reported by VerifyFlow. Results replayed from an earlier call in the same replay_scope were charged then, not now.' +
          (chargeUnknown ? ' charge_state_unknown counts errors that may have been charged; call again with the same emails to get their results without a second charge.' : ''),
      },
      stopped_early: run.stopped,
      cancelled: run.cancelled,
      time_budget_seconds: budgetMs / 1000,
      time_budget_reached: run.budgetReached,
      ...(totals.errors || totals.not_attempted
        ? { resume_hint: batchId
            ? `Call verify_emails again with batch_id "${batchId}" and the same emails to finish; completed emails are returned without a second charge (within 30 days).`
            : `Call verify_emails again today (UTC ${today}) with the same emails (without fresh: true) to continue; completed emails are returned without a second charge. After UTC midnight they would be checked and charged again, so pass a batch_id for work that may span midnight.` }
        : {}),
      results,
    };
    const allFailed = items.length > 0 && !run.budgetReached && totals.errors! + totals.not_attempted! === items.length;
    return allFailed ? fail(structured) : ok(structured);
  });

  server.registerTool('check_domain', {
    title: 'Check a domain\'s email setup (free)',
    description:
      'Free DNS-based check of a domain: mail routing (whether the domain accepts email: yes, no, maybe or unknown), MX, SPF, DMARC (with policy) ' +
      'and DKIM (default selector only), a domain health score, free-provider and disposable-domain indicators, and VerifyFlow\'s sending ' +
      'recommendation. Uses no credits and never checks whether a mailbox exists (use verify_email for that), so it is never permission to send. ' +
      'Read sending_recommendation.status_text first. "Check incomplete — retry later" (decision_provisional: true) means a DNS lookup did not ' +
      'finish: the raw decision is not final, overall_score is withheld, and the domain must be retried later (1, 5, 15 minutes), not treated as ' +
      'unable to receive email. When the domain is confirmed not to receive email (score_applicable: false) the score is withheld too. ' +
      'score_status "incomplete" means some lookups did not complete and overall_score is only a lower bound. The raw decision is always ' +
      'passed through unchanged. Free checks are limited per IP address (shared with everything on the same network); this server paces them, ' +
      'so do not loop over long domain lists. The blacklist check is not run and is reported as not checked.',
    inputSchema: z.object({
      domain: z.string().min(1).max(320).describe('A domain such as acme.com. An email address is also accepted; then its domain is checked and the address\'s role-based signal is included.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ domain }, ctx) => {
    const input = domain.trim();
    const at = input.lastIndexOf('@');
    const isEmail = at > 0;
    const host = normalizeDomain(isEmail ? input.slice(at + 1) : input);
    if (!host) return fail({ status: 'error', error: { code: 'invalid_domain', message: 'Give a domain like acme.com (or an email address).' } });
    const target = isEmail ? { email: `${input.slice(0, at)}@${host}` } : { domain: host };
    const limitError = (code: string, message: string, retryAfterMs: number, retryable: boolean) =>
      fail({ status: 'error', domain: host, error: { code, message, retryable, retry_after_seconds: Math.max(1, Math.ceil(retryAfterMs / 1000)), credits_consumed: 0 } });
    if (pacing.now() < guest.blockedUntil) {
      return limitError('daily_limit_reached', 'The daily limit for free domain checks from this IP address is used up (resets 00:00 UTC). No request was sent.',
        guest.blockedUntil - pacing.now(), false);
    }
    try {
      try {
        await domainLimiter.acquire(ctx.mcpReq.signal, pacing.now() + config.timeBudgetSeconds * 1000);
      } catch (e) {
        if (!(e instanceof BudgetExceededError)) throw e;
        return limitError('local_rate_limited', `This server paces free domain checks to ${config.domainChecksPerMinute} per minute (VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE) so others on the same IP address keep their share. No request was sent; call again shortly.`,
          60_000, true);
      }
      const res = await api.guestCheck(target, ctx.mcpReq.signal);
      if (!res.ok) {
        if (res.code === 'daily_limit_reached' && res.retryAfterMs) guest.blockedUntil = pacing.now() + res.retryAfterMs;
        return fail({ status: 'error', domain: host, error: { code: res.code, message: res.message,
          ...(typeof res.retryable === 'boolean' ? { retryable: res.retryable } : {}),
          ...(res.retryAfterMs ? { retry_after_seconds: Math.ceil(res.retryAfterMs / 1000) } : {}) } });
      }
      return ok({ status: 'checked', ...shapeDomainCheck(res.body, host, isEmail) });
    } catch (e) {
      if (e instanceof CancelledError) return fail({ status: 'error', domain: host, error: { code: 'cancelled', message: 'Cancelled.' } });
      throw e;
    }
  });

  return server;
}
