# VerifyFlow B2B MCP: a demonstration of the three tools

What an agent sees when it uses each tool. The outputs below were captured on 2026-12-29 with Claude Code running
verifyflow-mcp 0.1.2 against a **test backend**, which serves real VerifyFlow responses recorded against a test DNS
zone. The `.test` domains and `acme.test` addresses are test data, not real customers.

## 1. `check_domain` (free, no key)

> *"Check whether servfail.test, nullmx.test and spf-unavailable.test can receive email."*

| Domain | `status_text` | `decision` (raw) | `overall_score` | `score_status` | `mail_routing.verdict` |
|---|---|---|---|---|---|
| servfail.test | Check incomplete — retry later | DO NOT SEND | null (`check_incomplete`) | withheld | unknown, retryable |
| nullmx.test | Does not receive email: the domain publishes a null MX… | DO NOT SEND | null (`confirmed_no_mail`) | withheld | no |
| spf-unavailable.test | TEST BEFORE SENDING (Score incomplete) | TEST BEFORE SENDING | 77 (lower bound; range 77–83) | incomplete | yes |

What this shows:

- A DNS lookup that failed is **not** reported as a bad domain. The agent is told to retry (1, 5, 15 minutes).
- A domain that DNS confirms accepts no email is identified as such, and no misleading score is shown.
- A score built from incomplete evidence is shown as a lower bound.
- The raw `decision` is always passed through unchanged, and a domain check is never permission to send.

## 2. `verify_email` (1 credit for SAFE, CATCH_ALL or DEAD)

> *"Verify safe@acme.test."*

Result: `SAFE` (`accepted_control_rejected`): the mailbox accepted the address and a control address on the same
mail server was rejected. Credits: 1 used.

## 3. `verify_emails` (up to 100 per call)

> *"Verify dead@acme.test, unknown@acme.test and safe@acme.test."*

| Address | Classification | Credits |
|---|---|---|
| dead@acme.test | DEAD | 1 |
| unknown@acme.test | UNKNOWN | 0 (UNKNOWN is never charged) |
| safe@acme.test | SAFE | 0: already checked today, so returned from the earlier result without a second charge |

Totals: 1 credit used in this call. Repeating the call the same UTC day, or with the same `batch_id` within 30
days, returns the same results without charging again.

## Try it

1. Install: see the README (Claude Code, Claude Desktop, Cursor) or [WINDOWS.md](WINDOWS.md).
2. Start with `check_domain` on your own domain: it is free and needs no key.
3. Add a key and verify a few addresses from a real list. For CSV files and large lists, use Bulk Verification
   in the VerifyFlow app.
