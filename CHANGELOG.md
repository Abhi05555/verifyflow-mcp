# Changelog

## 0.1.2

Compatibility with VerifyFlow's mail-acceptance contract v3.2 for `check_domain`, correct handling of usage
limits, and safer installation instructions. Paid verification, billing, replay, idempotency and authentication
are unchanged.

- `check_domain`: new `mail_routing` (verdict yes / no / maybe / unknown, `dns_status`, `basis`, `retryable`,
  MX records, address fallback). An unrecognised or malformed value is reported as "cannot determine".
- `check_domain`: `sending_recommendation` passes `decision_basis`, `decision_provisional`, `score_applicable`,
  `score_complete`, `score_range` and `score_unavailable` through unchanged, and adds `status_text`, `rule`,
  `score_status` (complete / incomplete / withheld / not_reported), `score_withheld_reason` and
  `permission_to_send: false`. The raw `decision` is never changed.
- `check_domain`: when a DNS lookup did not finish, the result reads "Check incomplete — retry later", the score is
  withheld and a retry plan (1, 5, 15 minutes) is given. Before, the agent saw a final-looking "DO NOT SEND" and a
  score.
- `check_domain`: when DNS confirms the domain accepts no email, the score is withheld (`confirmed_no_mail`).
- `check_domain`: an incomplete score is flagged as a lower bound, and SPF / DMARC / DKIM lookups that did not
  finish are reported as `unavailable` rather than missing.
- `check_domain`: limit errors use the server's codes: `rate_limited`, `daily_limit_reached` (not retryable until
  00:00 UTC; further calls are refused locally until then), `busy` and `guest_paused`. The old fixed "30 per
  minute" text is gone. Free checks are paced to 10 per minute per process
  (`VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE`, 1–20), because the server's per-IP limits are shared by everything on
  the same network.
- `verify_email` / `verify_emails`: `daily_limit_reached`, `monthly_credit_cap`, `too_many_auth_failures`,
  `api_paused` and account suspension / deactivation stop the batch at once, reported as not charged, with
  `retry_after_seconds` and `scope`. Before, a daily limit was retried. A 429 with a wait over one hour is treated
  as an exhausted quota even without a known code. The `rate_limited` text now states the server's actual limit.
- `verify_email` / `verify_emails` evidence includes `decision_basis` (`"disposable"` marks DO_NOT_SEND as a risk
  policy, not a delivery failure).
- Replayed results label `credits_remaining` as the balance at the original check (`credits_remaining_as_of`);
  a batch's `credits.remaining` uses fresh results only.
- Docs: key prompts for bash, zsh and PowerShell (the old bash-only prompt failed in zsh and could leave the key
  in shell history), a warning against `--scope project` with a key, Windows instructions (`docs/WINDOWS.md`) and
  a demonstration (`docs/DEMO.md`). `server.json` no longer marks the key as required: `check_domain` works without it.

## 0.1.1

Security and billing-accuracy fixes. No new features; tool names, inputs and results are unchanged apart
from the points below.

- Security: HTTP redirects from the API URL are no longer followed, so the API key is only ever sent to
  `VERIFYFLOW_API_URL`. A redirect is reported as `unexpected_redirect` and stops a batch.
- Security: VerifyFlow API keys and key prefixes are removed from every tool result (errors, verdicts, nested
  evidence) and from log lines, whatever an upstream response contains.
- Fix: an `idempotency_key` reused for a different address is refused (`idempotency_key_reused`) instead of
  returning the other address's cached result.
- Fix: cached results expire within the API's 30-day replay window, counted from the original check.
- Billing accuracy: 500, 502, 504, undocumented 5xx responses and 503 `verification_unavailable` report
  `charge_state: "unknown"` (and `credits_consumed: null`) instead of "not charged". Only a 429 or an error
  code returned before any check runs counts as not charged; a retry with the same key returns the result
  without a second charge.
- Reliability: an explicit `Retry-After` (seconds or HTTP date) is honoured in full; a call never stays queued
  (for a concurrency slot or a rate-limit slot) past its time budget, even when no slot frees up; a cancelled
  call leaves the queue at once.
- Cache: an API replay that does not state its original check time is not cached.
- Wording: tool descriptions and README no longer claim that errors are always free, that retries are always
  safe or that SAFE guarantees delivery; they state the 30-day replay window, `fresh: true`, expired keys and
  the UTC-midnight boundary.

## 0.1.0

First public release.

- `verify_email`: verify one address (classification, reason, risk flags, evidence, credits).
- `verify_emails`: verify up to 100 addresses per call within the account's rate limits; returns
  partial results within a time budget so MCP clients do not time out.
- `check_domain`: free DNS-based domain check (MX, SPF, DMARC, DKIM at the default selector).
- Idempotent retries: the same address on the same UTC day is never charged twice.
