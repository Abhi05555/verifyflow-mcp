// Thin HTTP client for the two production endpoints this server uses:
//   POST /v1/verify    (API key, metered)  — see the VerifyFlow API documentation
//   POST /guest-check  (no auth, free)
// Every HTTP outcome is mapped to one of three kinds, so callers never interpret
// status codes themselves. Nothing that reaches a caller contains the API key, and redirects are
// never followed, so the key is only ever sent to the configured API URL.

import { redactIpLiterals, redactSecrets } from './redact.js';

export const USER_AGENT = 'verifyflow-mcp/0.1.2';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Outcome of one HTTP attempt against /v1/verify. */
export type VerifyAttempt =
  /** 200: a verdict (charged or not, per body.charged). */
  | { kind: 'ok'; body: Record<string, unknown> }
  /**
   * No verdict; the same Idempotency-Key may be retried after retryAfterMs. mayHaveCharged: the
   * server may have completed (and charged) the request; a retry with the same key replays it.
   */
  | { kind: 'retry'; code: string; message: string; retryAfterMs: number; mayHaveCharged: boolean }
  /** Retrying will not help. stopBatch: no other email can succeed either. */
  | { kind: 'fatal'; code: string; message: string; stopBatch: boolean; mayHaveCharged?: boolean;
      /** When the limit resets (daily / monthly / auth-failure limits), and which limit it was. */
      retryAfterMs?: number; scope?: string };

export class CancelledError extends Error {
  constructor() { super('Cancelled by the client'); this.name = 'CancelledError'; }
}

// Our own wording per documented error code (VerifyFlow API documentation). The server's text is
// used only as a fallback, with IP literals and credentials removed.
const FATAL_MESSAGES: Record<string, { message: string; stopBatch: boolean }> = {
  email_required: { message: 'No email address was given.', stopBatch: false },
  invalid_email: { message: 'Not a valid email address. Not charged.', stopBatch: false },
  invalid_idempotency_key: { message: 'The idempotency key may only use letters, digits, "_", "-", "." and ":" (1-128 characters).', stopBatch: false },
  malformed_json: { message: 'The request body was rejected as malformed.', stopBatch: false },
  request_too_large: { message: 'The request was too large.', stopBatch: false },
  idempotency_key_reused: { message: 'This idempotency key was already used for a different email. Use a new key.', stopBatch: false },
  invalid_api_key: { message: 'The VerifyFlow API key was rejected (missing, malformed, unknown or revoked, or the account is disabled). Check VERIFYFLOW_API_KEY.', stopBatch: true },
  insufficient_credits: { message: 'No VerifyFlow credits remaining. Buy credits in the app; nothing was charged.', stopBatch: true },
  terms_acceptance_required: { message: 'Sign in to app.veriflowb2b.com and accept the updated Terms; the API is blocked until then. Nothing was charged.', stopBatch: true },
  api_not_configured: { message: 'The VerifyFlow API is not enabled on this server.', stopBatch: true },
  paid_actions_paused: { message: 'VerifyFlow has temporarily paused paid checks. Nothing was charged; try again later.', stopBatch: true },
  api_paused: { message: 'The VerifyFlow API is temporarily paused. Nothing was charged; try again later.', stopBatch: true },
  // Quota exhausted until a UTC boundary: retrying earlier cannot succeed, so the batch stops.
  daily_limit_reached: { message: 'Daily API limit reached for this account or key (resets 00:00 UTC). Nothing was charged.', stopBatch: true },
  monthly_credit_cap: { message: 'Monthly credit limit reached for this account or key (resets 00:00 UTC on the 1st). Nothing was charged.', stopBatch: true },
  too_many_auth_failures: { message: 'Too many failed API key attempts from this address. Check VERIFYFLOW_API_KEY, then try again later. Nothing was charged.', stopBatch: true },
  account_suspended: { message: 'This VerifyFlow account is suspended. Nothing was charged; contact VerifyFlow support.', stopBatch: true },
  account_disabled: { message: 'This VerifyFlow account is disabled. Nothing was charged; contact VerifyFlow support.', stopBatch: true },
  account_deleted: { message: 'This VerifyFlow account no longer exists. Nothing was charged.', stopBatch: true },
};

// A 429 whose wait exceeds this is an exhausted quota, not a temporary rate limit, even if an older
// server sends no recognised code: the batch stops instead of waiting.
const QUOTA_RETRY_AFTER_MS = 3_600_000;

// Used only when the server gives no Retry-After. An explicit Retry-After is always honoured.
const RETRY_DEFAULT_MS: Record<string, number> = {
  rate_limited: 30_000,
  too_many_concurrent: 2_000,
  request_in_progress: 5_000,
  verification_unavailable: 30_000,
  auth_unavailable: 5_000,
};

// Retryable codes that are returned before any check runs, so nothing was charged. Every other
// retryable response, including verification_unavailable and any charged:false field, is treated
// conservatively as possibly charged; a retry with the same key resolves it without a second charge.
const NOT_CHARGED_RETRY = new Set(['rate_limited', 'too_many_concurrent', 'auth_unavailable']);

const MAY_HAVE_CHARGED_NOTE = ' The server may have completed (and charged) this check; retrying with the same idempotency key within 30 days returns it without a second charge.';

function parseRetryAfter(res: Response, body: Record<string, unknown> | null): number | null {
  const h = res.headers.get('retry-after')?.trim();
  if (h && /^\d+$/.test(h)) return Number(h) * 1000;
  if (h) {
    const at = Date.parse(h); // HTTP-date form
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const b = body?.retry_after;
  if (typeof b === 'number' && Number.isFinite(b) && b >= 0) return b * 1000;
  return null;
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  let text: string;
  try { text = await res.text(); } catch { return null; }
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Map a non-200 /v1/verify response to an attempt outcome. Exported for tests. */
export function classifyVerifyError(status: number, body: Record<string, unknown> | null, retryAfterMs: number | null): VerifyAttempt {
  const code = typeof body?.code === 'string' ? body.code : `http_${status}`;
  const serverText = typeof body?.error === 'string' ? safeServerText(body.error) : `HTTP ${status}`;

  const scope = typeof body?.scope === 'string' && /^[a-z_]{1,40}$/.test(body.scope) ? body.scope : undefined;
  const limitInfo = { ...(retryAfterMs !== null ? { retryAfterMs } : {}), ...(scope ? { scope } : {}) };

  const known = FATAL_MESSAGES[code];
  if (known) return { kind: 'fatal', code, message: known.message, stopBatch: known.stopBatch, ...limitInfo };
  if (status === 429 && retryAfterMs !== null && retryAfterMs > QUOTA_RETRY_AFTER_MS) {
    return { kind: 'fatal', code, message: `Usage limit reached; it resets in about ${Math.ceil(retryAfterMs / 3_600_000)} hour(s). Nothing was charged.`, stopBatch: true, ...limitInfo };
  }

  if (status === 409 || status === 429 || status >= 500) {
    const def = RETRY_DEFAULT_MS[code] ?? 5_000;
    // Only a 429 or one of the codes above proves nothing was charged. A 500/502/504 or an
    // undocumented 5xx can come from a gateway after the check completed.
    const mayHaveCharged = !(status === 429 || NOT_CHARGED_RETRY.has(code));
    const messages: Record<string, string> = {
      rate_limited: typeof body?.error === 'string' ? `${serverText}` : 'Rate limit reached.',
      too_many_concurrent: 'Too many concurrent requests on this account.',
      request_in_progress: 'The same request is still running on the server.',
      verification_unavailable: 'Verification service temporarily unavailable.',
      auth_unavailable: 'Account check temporarily unavailable.',
    };
    return { kind: 'retry', code, message: (messages[code] ?? serverText) + (mayHaveCharged ? MAY_HAVE_CHARGED_NOTE : ' Nothing charged.'),
      retryAfterMs: retryAfterMs ?? def, mayHaveCharged };
  }
  if (status === 401) return { kind: 'fatal', code: 'invalid_api_key', message: FATAL_MESSAGES.invalid_api_key!.message, stopBatch: true };
  if (status === 402) return { kind: 'fatal', code: 'insufficient_credits', message: FATAL_MESSAGES.insufficient_credits!.message, stopBatch: true };
  if (status === 428) return { kind: 'fatal', code: 'terms_acceptance_required', message: FATAL_MESSAGES.terms_acceptance_required!.message, stopBatch: true };
  return { kind: 'fatal', code, message: `${serverText} Not charged.`, stopBatch: false };
}

export type GuestCheckError = { ok: false; code: string; message: string; retryAfterMs?: number; retryable?: boolean };

/**
 * Map the free domain check's limit and pause responses (429 / 503) to a tool error. The limits are per
 * client IP address, so every MCP server behind the same address (a company network, a hosted runner)
 * shares them. Exported for tests.
 */
export function classifyGuestLimit(status: number, body: Record<string, unknown> | null, retryAfterMs: number | null): GuestCheckError | null {
  const code = typeof body?.code === 'string' ? body.code : null;
  if (status === 429 && code === 'daily_limit_reached') {
    return { ok: false, code, retryable: false, retryAfterMs: retryAfterMs ?? msToNextUtcDay(Date.now()),
      message: 'The daily limit for free domain checks from this IP address is used up (resets 00:00 UTC). It is shared by everything using the same IP address. Retrying before the reset will not help.' };
  }
  if (status === 429 && code === 'busy') {
    return { ok: false, code, retryable: true, retryAfterMs: retryAfterMs ?? 60_000,
      message: 'The free domain checker is busy. Try again in a few minutes.' };
  }
  if (status === 429) {
    return { ok: false, code: 'rate_limited', retryable: true, retryAfterMs: retryAfterMs ?? 60_000,
      message: 'Too many free domain checks from this IP address in the last minute. Wait retry_after_seconds before the next check; do not loop on this tool.' };
  }
  if (status === 503 && code === 'guest_paused') {
    return { ok: false, code, retryable: true, retryAfterMs: retryAfterMs ?? 300_000,
      message: 'The free domain checker is temporarily unavailable. Try again later.' };
  }
  return null;
}

export function msToNextUtcDay(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now;
}

/** Upstream text shown to the client: IP literals and credentials removed, length bounded. */
function safeServerText(s: string): string {
  return redactSecrets(redactIpLiterals(s)).slice(0, 300);
}

/** Any 3xx, or a fetch implementation that followed one anyway. */
function isRedirect(res: Response): boolean {
  return (res.status >= 300 && res.status < 400) || res.redirected;
}

const REDIRECT_MESSAGE = 'The VerifyFlow API URL answered with a redirect. It was not followed, so the API key was not sent anywhere else. Check VERIFYFLOW_API_URL.';

export interface ApiOptions {
  apiUrl: string;
  apiKey: string | null;
  requestTimeoutMs: number;
  fetch?: FetchLike;
}

export class VerifyFlowApi {
  private readonly fetchImpl: FetchLike;
  constructor(private readonly opts: ApiOptions) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  get hasApiKey(): boolean { return this.opts.apiKey !== null; }

  /** One attempt at POST /v1/verify. Throws CancelledError only when `signal` aborts. */
  async verifyOnce(email: string, idempotencyKey: string, signal?: AbortSignal, timeoutMs?: number): Promise<VerifyAttempt> {
    if (!this.opts.apiKey) {
      return { kind: 'fatal', code: 'api_key_missing', message: 'VERIFYFLOW_API_KEY is not set. Create a key in VerifyFlow → Settings → Developer.', stopBatch: true };
    }
    if (signal?.aborted) throw new CancelledError();
    const timeout = AbortSignal.timeout(Math.min(this.opts.requestTimeoutMs, timeoutMs ?? Infinity));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.opts.apiUrl}/v1/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.opts.apiKey,
          'Idempotency-Key': idempotencyKey,
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify({ email }),
        signal: combined,
        redirect: 'manual',
      });
    } catch {
      if (signal?.aborted) throw new CancelledError();
      // Timeout or network failure: the server may or may not have finished. Retrying
      // with the same Idempotency-Key is safe: a finished request is replayed, not re-charged.
      if (timeout.aborted) return { kind: 'retry', code: 'timeout', message: 'The request timed out. A retry with the same idempotency key within 30 days does not charge twice.', retryAfterMs: 2_000, mayHaveCharged: true };
      return { kind: 'retry', code: 'network_error', message: 'Could not reach VerifyFlow. A retry with the same idempotency key within 30 days does not charge twice.', retryAfterMs: 2_000, mayHaveCharged: true };
    }
    if (isRedirect(res)) {
      await res.body?.cancel().catch(() => undefined);
      // The documented API never redirects; whatever answered cannot be shown not to have charged.
      return { kind: 'fatal', code: 'unexpected_redirect', message: REDIRECT_MESSAGE, stopBatch: true, mayHaveCharged: true };
    }
    const body = await readJson(res);
    if (res.status === 200) {
      if (!body || typeof body.final_bucket !== 'string' || typeof body.charged !== 'boolean') {
        // Unknown body shape: billing state unknown, so a retry (which replays) is the only safe step.
        return { kind: 'retry', code: 'malformed_response', message: 'VerifyFlow returned an unexpected response.', retryAfterMs: 2_000, mayHaveCharged: true };
      }
      return { kind: 'ok', body };
    }
    return classifyVerifyError(res.status, body, parseRetryAfter(res, body));
  }

  /** POST /guest-check. Free, unauthenticated: the API key is deliberately not sent. */
  async guestCheck(target: { domain: string } | { email: string }, signal?: AbortSignal):
    Promise<{ ok: true; body: Record<string, unknown> } | GuestCheckError> {
    const timeout = AbortSignal.timeout(this.opts.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.opts.apiUrl}/guest-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify(target),
        signal: combined,
        redirect: 'manual',
      });
    } catch {
      if (signal?.aborted) throw new CancelledError();
      return timeout.aborted
        ? { ok: false, code: 'timeout', message: 'The domain check timed out.' }
        : { ok: false, code: 'network_error', message: 'Could not reach VerifyFlow.' };
    }
    if (isRedirect(res)) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: 'unexpected_redirect', message: REDIRECT_MESSAGE };
    }
    const body = await readJson(res);
    if (res.status === 200 && body && Array.isArray(body.addons)) return { ok: true, body };
    if (res.status === 429 || res.status === 503) {
      const mapped = classifyGuestLimit(res.status, body, parseRetryAfter(res, body));
      if (mapped) return mapped;
    }
    if (res.status === 200) return { ok: false, code: 'malformed_response', message: 'VerifyFlow returned an unexpected response.' };
    const text = typeof body?.error === 'string' ? safeServerText(body.error) : `HTTP ${res.status}`;
    return { ok: false, code: `http_${res.status}`, message: `Domain check failed: ${text}` };
  }
}
