# Changelog

## 0.1.0

First public release.

- `verify_email`: verify one address (classification, reason, risk flags, evidence, credits).
- `verify_emails`: verify up to 100 addresses per call within the account's rate limits; returns
  partial results within a time budget so MCP clients do not time out.
- `check_domain`: free DNS-based domain check (MX, SPF, DMARC, DKIM at the default selector).
- Idempotent retries: the same address on the same UTC day is never charged twice.
