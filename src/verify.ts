// Retry, pacing and batching around POST /v1/verify.
//
// Billing safety rests on the API's Idempotency-Key contract (VerifyFlow API documentation): a key
// reused within 30 days for the same email returns the original result with
// idempotent_replay: true and no second check or charge. Every attempt for one email
// therefore reuses one key, and a batch's keys are derived from (batch_id, email), so
// re-running a batch with the same batch_id never charges an email twice.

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
  constructor(private readonly max: number, private readonly now: () => number = Date.now,
    private readonly sleep: Sleep = realSleep, private readonly windowMs = 60_000) {}

  /** Waits for a slot. If none frees up before `notAfter`, throws BudgetExceededError without taking one. */
  acquire(signal?: AbortSignal, notAfter?: number): Promise<void> {
    const next = this.chain.then(async () => {
      for (;;) {
        const t = this.now();
        this.starts = this.starts.filter((s) => t - s < this.windowMs);
        if (this.starts.length < this.max) { this.starts.push(t); return; }
        const wait = this.starts[0]! + this.windowMs - t + 5;
        if (notAfter !== undefined && t + wait > notAfter) throw new BudgetExceededError();
        await this.sleep(wait, signal);
      }
    });
    // A cancelled waiter must not block the ones behind it.
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** Counting semaphore: at most `max` requests in flight, process-wide. */
export class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

/**
 * Results already obtained in this server process, keyed by Idempotency-Key. A resumed
 * batch returns finished addresses from here instead of spending rate-limit slots on API
 * replays. Same billing meaning as an API replay: the charge, if any, happened earlier.
 */
export class ResultCache {
  private map = new Map<string, Record<string, unknown>>();
  constructor(private readonly max = 5000) {}
  get(key: string) { return this.map.get(key); }
  set(key: string, body: Record<string, unknown>) {
    this.map.delete(key);
    this.map.set(key, body);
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
      error: { code: string; message: string; charge_state: ChargeState; retry_safe: boolean }; stopBatch: boolean };

// Outcomes after which the server may have completed (and charged) the request even
// though we never saw the response. A later retry with the same key resolves it.
const AMBIGUOUS_CODES = new Set(['timeout', 'network_error', 'malformed_response', 'request_in_progress']);

const MAX_ATTEMPTS = 8;
const MAX_SINGLE_WAIT_MS = 30_000;

/**
 * Time limits for one address. startBy: the first attempt must start by then, otherwise
 * BudgetExceededError is thrown and nothing was sent. hardDeadline: no retry waits or
 * request time beyond it (the result may then be "charge_state: unknown", which a retry
 * with the same key resolves without a second charge).
 */
export interface Budget { startBy?: number; hardDeadline?: number }

export async function verifyWithRetry(api: VerifyFlowApi, email: string, idempotencyKey: string,
  pacing: Pacing, signal?: AbortSignal, budget: Budget = {}): Promise<EmailOutcome> {
  const cached = pacing.cache.get(idempotencyKey);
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
    attempts++;
    last = await pacing.semaphore.run(() => {
      const left = deadline - pacing.now();
      return api.verifyOnce(email, idempotencyKey, signal, Number.isFinite(left) ? Math.max(1_000, left) : undefined);
    });
    if (last.kind === 'ok') {
      const { idempotent_replay: _r, replay_source: _s, ...original } = last.body;
      // Cache the result as first seen (replay flags are re-added on a cache hit).
      if (!pacing.cache.get(idempotencyKey)) pacing.cache.set(idempotencyKey, original);
      const body = last.body.idempotent_replay === true ? { ...last.body, replay_source: 'api' } : last.body;
      return { status: 'verified', email, idempotency_key: idempotencyKey, attempts, body };
    }
    if (last.kind === 'fatal') {
      return { status: 'error', email, idempotency_key: idempotencyKey, attempts, stopBatch: last.stopBatch,
        error: { code: last.code, message: last.message,
          // A fatal answer after an ambiguous attempt cannot prove the earlier attempt was not charged.
          charge_state: ambiguous ? 'unknown' : 'not_charged', retry_safe: true } };
    }
    if (AMBIGUOUS_CODES.has(last.code)) ambiguous = true;
    const wait = Math.min(last.retryAfterMs, MAX_SINGLE_WAIT_MS);
    if (pacing.now() + wait >= deadline) break;
    await pacing.sleep(wait, signal);
  }
  const code = last && last.kind === 'retry' ? last.code : 'retry_exhausted';
  const message = last && last.kind === 'retry' ? last.message : 'Gave up.';
  return { status: 'error', email, idempotency_key: idempotencyKey, attempts, stopBatch: false,
    error: { code, message: `${message} Gave up after ${attempts} attempt(s). Retrying with the same idempotency key cannot charge twice.`,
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
  stopped: { code: string; message: string } | null;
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
        if (out.status === 'error' && out.stopBatch && !stopped) stopped = { code: out.error.code, message: out.error.message };
      } catch (e) {
        if (e instanceof BudgetExceededError) {
          budgetReached = true;
          outcomes[i] = { status: 'not_attempted', email: item.email, idempotency_key: item.key, reason: BUDGET_REASON };
          continue;
        }
        if (!(e instanceof CancelledError)) throw e;
        cancelled = true;
        outcomes[i] = { status: 'error', email: item.email, idempotency_key: item.key, attempts: 0, stopBatch: false,
          error: { code: 'cancelled', message: 'Cancelled while in progress. Re-run with the same batch_id to get the result without a second charge.',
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
