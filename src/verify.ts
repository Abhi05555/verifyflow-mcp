// Retry, pacing and batching around POST /v1/verify.
//
// Billing safety rests on the API's Idempotency-Key contract (VerifyFlow API documentation): a key
// reused within 30 days for the same email returns the original result with
// idempotent_replay: true and no second check or charge. Every attempt for one email
// therefore reuses one key, and a batch's keys are derived from (batch_id, email), so
// re-running a batch with the same batch_id within the 30-day replay window does not charge an email twice.

import { createHash, randomUUID } from 'node:crypto';
import { CancelledError, type VerifyAttempt, type VerifyFlowApi } from './api.js';

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Thrown when a check could not start before the caller's time budget ran out. Nothing was sent. */
export class BudgetExceededError extends Error {
  constructor() { super('Time budget reached before this check could start'); this.name = 'BudgetExceededError'; }
}

export const realSleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new CancelledError());
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(new CancelledError()); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Sliding-window limiter: at most `max` attempts started in any 60 s window, process-wide. */
export class RateLimiter {
  private starts: number[] = [];
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  constructor(private readonly max: number, private readonly now: () => number = Date.now,
    private readonly sleep: Sleep = realSleep, private readonly windowMs = 60_000) {}

  /**
   * Earliest time a new caller can get a slot, if every caller already waiting takes one first.
   * Each start must come at least one window after the start `max` places before it.
   */
  private earliestSlot(t: number): number {
    const times = this.starts.filter((s) => t - s < this.windowMs);
    for (let j = 0; j <= this.pending; j++) {
      const ref = times.length - this.max;
      times.push(ref < 0 ? t : Math.max(t, times[ref]! + this.windowMs + 5));
    }
    return times[times.length - 1]!;
  }

  /**
   * Waits for a slot. If none can be had before `notAfter`, throws BudgetExceededError without
   * taking one, and does so at once rather than after waiting behind other callers.
   */
  acquire(signal?: AbortSignal, notAfter?: number): Promise<void> {
    if (notAfter !== undefined && this.earliestSlot(this.now()) > notAfter) return Promise.reject(new BudgetExceededError());
    this.pending++; // counted until it has a slot or gives up, including while it sleeps at the head
    const next = this.chain.then(async () => {
      try {
        for (;;) {
          const t = this.now();
          this.starts = this.starts.filter((s) => t - s < this.windowMs);
          if (this.starts.length < this.max) { this.starts.push(t); return; }
          const wait = this.starts[0]! + this.windowMs - t + 5;
          if (notAfter !== undefined && t + wait > notAfter) throw new BudgetExceededError();
          await this.sleep(wait, signal);
        }
      } finally {
        this.pending--;
      }
    });
    // A cancelled waiter must not block the ones behind it.
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/**
 * Counting semaphore: at most `max` requests in flight, process-wide. A queued caller leaves the
 * queue at once when cancelled, and with BudgetExceededError when `maxWait` runs out first.
 */
export class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal, maxWait?: { ms: number; sleep: Sleep }): Promise<T> {
    if (signal?.aborted) throw new CancelledError();
    if (this.active >= this.max) {
      if (maxWait && maxWait.ms <= 0) throw new BudgetExceededError();
      // The slot is handed over directly by the releasing caller (active is not decremented then).
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const stopTimer = new AbortController();
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          const i = this.waiters.indexOf(grant);
          if (i >= 0) this.waiters.splice(i, 1);
          signal?.removeEventListener('abort', onAbort);
          stopTimer.abort();
          if (err) reject(err); else resolve();
        };
        const grant = () => finish();
        const onAbort = () => finish(new CancelledError());
        this.waiters.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
        maxWait?.sleep(maxWait.ms, stopTimer.signal).then(() => finish(new BudgetExceededError()), () => undefined);
      });
    } else {
      this.active++;
    }
    try { return await fn(); } finally {
      const next = this.waiters.shift();
      if (next) next(); else this.active--;
    }
  }
}

// The API replays a key for 30 days after the original check. Cached entries expire a day
// earlier, counted from the original check time, so the cache never answers for a key the API
// would treat as new (a client clock that runs slow is covered by the margin).
export const CACHE_TTL_MS = 29 * 86_400_000;

/**
 * Results already obtained in this server process, keyed by Idempotency-Key. A resumed
 * batch returns finished addresses from here instead of spending rate-limit slots on API
 * replays. Same billing meaning as an API replay: the charge, if any, happened earlier.
 * Like the API, an entry answers only for the exact address it was obtained for.
 */
export class ResultCache {
  private map = new Map<string, { email: string; body: Record<string, unknown>; expiresAt: number }>();
  constructor(private readonly max = 5000) {}
  /** 'mismatch': this key was used for a different address (the API would answer 422). */
  lookup(key: string, email: string, now: number): Record<string, unknown> | 'mismatch' | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (now >= e.expiresAt) { this.map.delete(key); return undefined; }
    return e.email === email ? e.body : 'mismatch';
  }
  set(key: string, email: string, body: Record<string, unknown>, now: number) {
    // Expiry counts from the original check (checked_at), never from when a replay was retrieved.
    // Without checked_at the result is a fresh check made just now (callers do not cache undated replays).
    const checked = typeof body.checked_at === 'string' ? Date.parse(body.checked_at) : NaN;
    const origin = Number.isFinite(checked) ? Math.min(now, checked) : now;
    this.map.delete(key);
    this.map.set(key, { email, body, expiresAt: origin + CACHE_TTL_MS });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}

export interface Pacing {
  cache: ResultCache;
  limiter: RateLimiter;
  semaphore: Semaphore;
  sleep: Sleep;
  now: () => number;
  perEmailDeadlineMs: number;
}

/** Billing state of an email that did not produce a verdict. */
export type ChargeState = 'not_charged' | 'unknown';

export type EmailOutcome =
  | { status: 'verified'; email: string; idempotency_key: string; attempts: number; body: Record<string, unknown> }
  | { status: 'error'; email: string; idempotency_key: string; attempts: number;
      error: { code: string; message: string; charge_state: ChargeState; retry_safe: boolean;
        /** Seconds until the limit resets (quota errors), and which limit (account_day, key_month, ...). */
        retry_after_seconds?: number; scope?: string }; stopBatch: boolean };

const MAX_ATTEMPTS = 8;
// A request is not started with less time than this left: it could not finish, and an
// unfinished request leaves the charge state unknown.
const MIN_ATTEMPT_MS = 1_000;

/**
 * Time limits for one address. startBy: the first attempt must start by then, otherwise
 * BudgetExceededError is thrown and nothing was sent. hardDeadline: no retry waits or
 * request time beyond it (the result may then be "charge_state: unknown", which a retry
 * with the same key resolves without a second charge).
 */
export interface Budget { startBy?: number; hardDeadline?: number }

export async function verifyWithRetry(api: VerifyFlowApi, email: string, idempotencyKey: string,
  pacing: Pacing, signal?: AbortSignal, budget: Budget = {}): Promise<EmailOutcome> {
  const cached = pacing.cache.lookup(idempotencyKey, email, pacing.now());
  if (cached === 'mismatch') {
    return { status: 'error', email, idempotency_key: idempotencyKey, attempts: 0, stopBatch: false,
      error: { code: 'idempotency_key_reused', message: 'This idempotency key was already used for a different email. Use a new key. Nothing was sent or charged.',
        charge_state: 'not_charged', retry_safe: true } };
  }
  if (cached) {
    return { status: 'verified', email, idempotency_key: idempotencyKey, attempts: 0,
      body: { ...cached, idempotent_replay: true, replay_source: 'session_cache' } };
  }
  const deadline = Math.min(pacing.now() + pacing.perEmailDeadlineMs, budget.hardDeadline ?? Infinity);
  let attempts = 0;
  let ambiguous = false;
  let last: VerifyAttempt | null = null;

  while (attempts < MAX_ATTEMPTS) {
    if (attempts === 0) {
      await pacing.limiter.acquire(signal, budget.startBy); // BudgetExceededError propagates: nothing sent
    } else {
      try { await pacing.limiter.acquire(signal, deadline); } catch (e) { if (e instanceof BudgetExceededError) break; throw e; }
    }
    const first = attempts === 0;
    // Waiting for a concurrency slot (calls can overlap) is bounded by the same limits, and they are
    // checked again once a slot is granted.
    const startLimit = Math.min(deadline - MIN_ATTEMPT_MS, first && budget.startBy !== undefined ? budget.startBy : Infinity);
    let attempt: VerifyAttempt | null;
    try {
      attempt = await pacing.semaphore.run(async () => {
        const t = pacing.now();
        const late = first && budget.startBy !== undefined && t > budget.startBy;
        if (late || deadline - t < MIN_ATTEMPT_MS) return null;
        return api.verifyOnce(email, idempotencyKey, signal, deadline - t);
      }, signal, { ms: startLimit - pacing.now(), sleep: pacing.sleep });
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) throw e;
      attempt = null;
    }
    if (attempt === null) {
      if (first) throw new BudgetExceededError(); // nothing sent
      break;
    }
    attempts++;
    last = attempt;
    if (last.kind === 'ok') {
      const { idempotent_replay: _r, replay_source: _s, ...original } = last.body;
      // Cache the result as first seen (replay flags are re-added on a cache hit). Expiry counts from the
      // original check time; an API replay that does not state it is not cached, since retrieval time
      // could be up to 30 days later than the check.
      const datedReplay = last.body.idempotent_replay !== true || Number.isFinite(Date.parse(String(last.body.checked_at)));
      if (datedReplay && pacing.cache.lookup(idempotencyKey, email, pacing.now()) === undefined) pacing.cache.set(idempotencyKey, email, original, pacing.now());
      const body = last.body.idempotent_replay === true ? { ...last.body, replay_source: 'api' } : last.body;
      return { status: 'verified', email, idempotency_key: idempotencyKey, attempts, body };
    }
    if (last.kind === 'fatal') {
      return { status: 'error', email, idempotency_key: idempotencyKey, attempts, stopBatch: last.stopBatch,
        error: { code: last.code, message: last.message,
          // A fatal answer after an ambiguous attempt cannot prove the earlier attempt was not charged.
          charge_state: ambiguous || last.mayHaveCharged ? 'unknown' : 'not_charged', retry_safe: true,
          ...(last.retryAfterMs !== undefined ? { retry_after_seconds: Math.ceil(last.retryAfterMs / 1000) } : {}),
          ...(last.scope ? { scope: last.scope } : {}) } };
    }
    if (last.mayHaveCharged) ambiguous = true;
    // An explicit Retry-After is honoured in full; if it does not fit the deadline, stop here.
    const wait = last.retryAfterMs;
    if (pacing.now() + wait >= deadline) break;
    await pacing.sleep(wait, signal);
  }
  const code = last && last.kind === 'retry' ? last.code : 'retry_exhausted';
  const message = last && last.kind === 'retry' ? last.message : 'Gave up.';
  return { status: 'error', email, idempotency_key: idempotencyKey, attempts, stopBatch: false,
    error: { code, message: `${message} Gave up after ${attempts} attempt(s); a retry with the same idempotency key within 30 days does not charge twice.`,
      charge_state: ambiguous ? 'unknown' : 'not_charged', retry_safe: true } };
}

export const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** UTC calendar date (YYYY-MM-DD) of a timestamp: the default replay scope. */
export function utcDate(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }

/**
 * Default key when the caller gives none: same address + same UTC day => same key.
 * A retry after a client timeout (when the caller never saw any key) therefore replays
 * instead of charging again. Keys are scoped to the account by the server.
 */
export function dayKey(dateUtc: string, email: string): string {
  return `mcpd:${createHash('sha256').update(`${dateUtc}\n${canonicalEmail(email)}`).digest('hex').slice(0, 48)}`;
}

export function newBatchId(): string { return randomUUID().replace(/-/g, ''); }
export function newSingleKey(): string { return `mcp-${randomUUID()}`; }

/** Deterministic per-email key: same batch_id + same email => same key => replay, not re-charge. */
export function batchKey(batchId: string, email: string): string {
  return `mcpb:${createHash('sha256').update(`${batchId}\n${canonicalEmail(email)}`).digest('hex').slice(0, 48)}`;
}

/**
 * The address exactly as the API will compare it: trimmed and with <...> removed, case kept
 * (the API trims, removes <...> and compares the rest exactly when matching an Idempotency-Key).
 * Keys are derived from this form, so a key is never reused for an address the server sees as different.
 */
export function canonicalEmail(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  return s;
}

/** Duplicate detection within one call is case-insensitive (the first spelling is kept). */
export function dedupeKey(raw: string): string { return canonicalEmail(raw).toLowerCase(); }

export interface BatchItem { email: string; key: string }

export interface BatchRun {
  outcomes: Array<EmailOutcome | { status: 'not_attempted'; email: string; idempotency_key: string; reason: { code: string; message: string } }>;
  stopped: { code: string; message: string; retry_after_seconds?: number; scope?: string } | null;
  cancelled: boolean;
  budgetReached: boolean;
}

const BUDGET_REASON = { code: 'time_budget', message: 'Not started: this call\'s time budget was reached. Call again to continue; nothing was charged for it.' };

export async function runBatch(api: VerifyFlowApi, items: BatchItem[], pacing: Pacing,
  opts: { concurrency: number; signal?: AbortSignal; budget?: Budget; onProgress?: (done: number, total: number) => Promise<void> | void }): Promise<BatchRun> {
  const outcomes: BatchRun['outcomes'] = new Array(items.length);
  let next = 0;
  let done = 0;
  let stopped: BatchRun['stopped'] = null;
  let cancelled = false;
  let budgetReached = false;
  const startBy = opts.budget?.startBy;

  const worker = async () => {
    for (;;) {
      if (stopped || cancelled || budgetReached || opts.signal?.aborted) return;
      if (startBy !== undefined && pacing.now() >= startBy) { budgetReached = true; return; }
      const i = next++;
      if (i >= items.length) return;
      const item = items[i]!;
      try {
        const out = await verifyWithRetry(api, item.email, item.key, pacing, opts.signal, opts.budget);
        outcomes[i] = out;
        if (out.status === 'error' && out.stopBatch && !stopped) {
          stopped = { code: out.error.code, message: out.error.message,
            ...(out.error.retry_after_seconds !== undefined ? { retry_after_seconds: out.error.retry_after_seconds } : {}),
            ...(out.error.scope ? { scope: out.error.scope } : {}) };
        }
      } catch (e) {
        if (e instanceof BudgetExceededError) {
          budgetReached = true;
          outcomes[i] = { status: 'not_attempted', email: item.email, idempotency_key: item.key, reason: BUDGET_REASON };
          continue;
        }
        if (!(e instanceof CancelledError)) throw e;
        cancelled = true;
        outcomes[i] = { status: 'error', email: item.email, idempotency_key: item.key, attempts: 0, stopBatch: false,
          error: { code: 'cancelled', message: 'Cancelled while in progress. Re-run with the same emails and scope (batch_id, or the same UTC day) to get the result without a second charge.',
            charge_state: 'unknown', retry_safe: true } };
      }
      done++;
      try { await opts.onProgress?.(done, items.length); } catch { /* progress is best effort */ }
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(opts.concurrency, items.length)) }, worker);
  await Promise.all(workers);
  if (opts.signal?.aborted) cancelled = true;

  for (let i = 0; i < items.length; i++) {
    if (outcomes[i]) continue;
    const item = items[i]!;
    const reason = stopped ?? (cancelled
      ? { code: 'cancelled', message: 'Cancelled before this email was checked.' }
      : budgetReached ? BUDGET_REASON : { code: 'not_attempted', message: 'Not checked.' });
    outcomes[i] = { status: 'not_attempted', email: item.email, idempotency_key: item.key, reason };
  }
  return { outcomes, stopped, cancelled, budgetReached };
}
