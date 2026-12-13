# Changelog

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
