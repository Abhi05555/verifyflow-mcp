// Runtime configuration, read once from the environment.
//
// The API key is only ever placed in the X-API-Key request header. It is never
// logged, never returned in a tool result and never included in an error message.

export const DEFAULT_API_URL = 'https://verifyflow-backend-229215104320.asia-southeast1.run.app';

// Documented limits for /v1/verify: 60 requests/min and
// 5 concurrent requests per account. The defaults stay under them so the app
// and other integrations on the same account keep some headroom.
export const SERVER_MAX_PER_MINUTE = 60;
export const SERVER_MAX_CONCURRENCY = 5;

// Many MCP hosts stop a tool call after about 60 seconds, and progress notifications do not
// always extend that. 45 s leaves room for in-flight checks to finish and the reply to arrive.
export const DEFAULT_TIME_BUDGET_SECONDS = 45;
export const MIN_TIME_BUDGET_SECONDS = 10;
export const MAX_TIME_BUDGET_SECONDS = 3600;

// /guest-check allows 20 checks per minute and 200 per day per client IP address, shared by every
// caller behind that address. The default pace leaves room for others on the same network.
export const GUEST_MAX_PER_MINUTE = 20;
export const DEFAULT_DOMAIN_CHECKS_PER_MINUTE = 10;

export interface Config {
  apiKey: string | null;
  apiUrl: string;
  requestTimeoutMs: number;
  perEmailDeadlineMs: number;
  maxPerMinute: number;
  maxConcurrency: number;
  /** Default seconds a tool call may run before returning what it has (MCP hosts stop long calls). */
  timeBudgetSeconds: number;
  /** Free domain checks this process starts per minute (the server allows 20/min and 200/day per IP). */
  domainChecksPerMinute: number;
}

export class ConfigError extends Error {}

const API_KEY_RE = /^vf_live_[A-Za-z0-9_-]{43}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function intFromEnv(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawKey = (env.VERIFYFLOW_API_KEY ?? '').trim();
  // A malformed key is reported without echoing any part of it.
  if (rawKey && !API_KEY_RE.test(rawKey)) {
    throw new ConfigError('VERIFYFLOW_API_KEY is not a valid VerifyFlow key (expected vf_live_ followed by 43 characters)');
  }

  const apiUrlRaw = (env.VERIFYFLOW_API_URL ?? '').trim() || DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(apiUrlRaw);
  } catch {
    throw new ConfigError('VERIFYFLOW_API_URL is not a valid URL');
  }
  // The key must never travel in clear text or to an unexpected scheme.
  // Plain http is allowed only for a local mock server (tests).
  const isLocal = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw new ConfigError('VERIFYFLOW_API_URL must use https (http is allowed only for localhost)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigError('VERIFYFLOW_API_URL must not contain credentials, a query string or a fragment');
  }

  return {
    apiKey: rawKey || null,
    apiUrl: url.toString().replace(/\/+$/, ''),
    requestTimeoutMs: intFromEnv(env, 'VERIFYFLOW_TIMEOUT_MS', 60_000, 1_000, 300_000),
    perEmailDeadlineMs: intFromEnv(env, 'VERIFYFLOW_EMAIL_DEADLINE_MS', 180_000, 1_000, 600_000),
    maxPerMinute: intFromEnv(env, 'VERIFYFLOW_MAX_PER_MINUTE', 50, 1, SERVER_MAX_PER_MINUTE),
    maxConcurrency: intFromEnv(env, 'VERIFYFLOW_MAX_CONCURRENCY', SERVER_MAX_CONCURRENCY, 1, SERVER_MAX_CONCURRENCY),
    timeBudgetSeconds: intFromEnv(env, 'VERIFYFLOW_TIME_BUDGET_SECONDS', DEFAULT_TIME_BUDGET_SECONDS, MIN_TIME_BUDGET_SECONDS, MAX_TIME_BUDGET_SECONDS),
    domainChecksPerMinute: intFromEnv(env, 'VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE', DEFAULT_DOMAIN_CHECKS_PER_MINUTE, 1, GUEST_MAX_PER_MINUTE),
  };
}
