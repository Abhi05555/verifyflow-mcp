# VerifyFlow B2B MCP

[![VerifyFlow B2B MCP on Glama](https://glama.ai/mcp/servers/Abhi05555/verifyflow-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Abhi05555/verifyflow-mcp)

An MCP server that lets Claude, Cursor and other MCP clients verify B2B email addresses and check a domain's
email setup with [VerifyFlow](https://veriflowb2b.com). It runs locally over stdio and calls the public VerifyFlow API.

| Tool | What it does | Cost |
|---|---|---|
| `verify_email` | Verifies one address: classification, reason, reason code, risk flags (role, disposable, spam trap, low quality), evidence and credits used. | 1 credit for SAFE, CATCH_ALL or DEAD. UNKNOWN is not charged; errors are not charged unless `charge_state` is `"unknown"`. |
| `verify_emails` | Verifies up to 100 addresses per call, one API check each, within your account's rate limits. Returns per-address results, totals and credits actually used. | Same rule, per address. |
| `check_domain` | Free DNS check: whether the domain accepts email (mail routing), MX, SPF, DMARC (with policy), DKIM (default selector), domain health score, free-provider and disposable indicators, sending recommendation. Never checks a mailbox. | Free. No API key needed. |

`verify_emails` is for short lists. For CSV files or large lists, use Bulk Verification in the
[VerifyFlow app](https://app.veriflowb2b.com).

## Requirements

- Node.js 22 or later.
- For `verify_email` and `verify_emails`: a VerifyFlow account with credits and the current Terms accepted, and an
  API key (in the app, **Settings → Developer → Create key**; the full key `vf_live_…` is shown once).
- `check_domain` needs no account and no key. Without a key the server starts with only `check_domain` usable.

## Install

Keep the key out of commands, shell history and repositories. Read it into an environment variable first, with the
command for your shell (the key is not echoed while you type or paste it):

```bash
# bash
read -rsp 'VerifyFlow API key: ' VERIFYFLOW_API_KEY && export VERIFYFLOW_API_KEY && echo
```

```zsh
# zsh (macOS default): bash's "read -p" does not work in zsh
read -rs 'VERIFYFLOW_API_KEY?VerifyFlow API key: ' && export VERIFYFLOW_API_KEY && echo
```

```powershell
# PowerShell 7+
$env:VERIFYFLOW_API_KEY = Read-Host 'VerifyFlow API key' -MaskInput
# Windows PowerShell 5.1
$s = Read-Host 'VerifyFlow API key' -AsSecureString; $env:VERIFYFLOW_API_KEY = [System.Net.NetworkCredential]::new('', $s).Password
```

**Claude Code** (stores the key in your user-level `~/.claude.json`, readable only by you):

```bash
claude mcp add verifyflow -e VERIFYFLOW_API_KEY="$VERIFYFLOW_API_KEY" -- npx -y verifyflow-mcp
```

On Windows (PowerShell), quote the separator so PowerShell passes it on:

```powershell
claude mcp add verifyflow -e VERIFYFLOW_API_KEY="$env:VERIFYFLOW_API_KEY" "--" npx -y verifyflow-mcp
```

Do not use `--scope project` with a key: that writes it to `.mcp.json`, a file meant to be committed.

**Claude Desktop**: open Settings → Developer → Edit Config, add the server below, save, then quit Claude Desktop
completely and start it again. The file is `%APPDATA%\Claude\claude_desktop_config.json` on Windows and
`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS. The key is stored there in plain text,
readable by your user account; do not share or sync that file.

```json
{
  "mcpServers": {
    "verifyflow": {
      "command": "npx",
      "args": ["-y", "verifyflow-mcp"],
      "env": { "VERIFYFLOW_API_KEY": "vf_live_…" }
    }
  }
}
```

For `check_domain` only, leave out the `env` block. Step-by-step Windows instructions: [docs/WINDOWS.md](docs/WINDOWS.md).

**Cursor**: add the same `mcpServers` entry to your global `mcp.json` (`~/.cursor/mcp.json`; on Windows
`%USERPROFILE%\.cursor\mcp.json`), not to a project's `.cursor/mcp.json`, so the key is never committed.

**Other MCP clients**: command `npx`, arguments `-y verifyflow-mcp`, and `VERIFYFLOW_API_KEY` in the environment.

## Classifications

| Classification | Meaning | Charged |
|---|---|---|
| `SAFE` | The mailbox accepted the address and a control address on the same mail server was rejected: deliverable at the time of the check. Not a guarantee of delivery or inbox placement. | yes |
| `CATCH_ALL` | The domain accepts every address, so this mailbox cannot be confirmed. | yes |
| `UNKNOWN` | No conclusive answer (temporary error, timeout, block, disposable or spam-trap pattern). | **no** |
| `DEAD` | The address or its domain does not accept mail. Do not send. | yes |

Some accounts may still receive the older `PROTECTED` or `RISKY` classifications. Whether a result was charged
always comes from the API's own `charged` field.

## Long lists and client timeouts

MCP clients stop a tool call that runs too long. Progress updates do not always extend that limit. So each
`verify_emails` call returns within its **time budget**: 45 seconds by default. Addresses it did not reach are
listed as `not_attempted` (not charged) with `time_budget_reached: true`. To continue, call again with the same
list on the same UTC day (or with the same `batch_id`): finished addresses come back instantly from the session cache
with no new charge, and the rest are checked. At the
default 50 checks per minute, one call covers roughly 25–50 addresses, so 100 addresses take 2–4 calls.

| Client | Guidance |
|---|---|
| Claude Code | The per-call limit is set by the `MCP_TOOL_TIMEOUT` environment variable (milliseconds), and progress does not extend it. To verify 100 addresses in one call, start Claude Code with `MCP_TOOL_TIMEOUT=300000` and add the server with `-e VERIFYFLOW_TIME_BUDGET_SECONDS=240`. Otherwise keep the default. |
| Claude Desktop | We know of no documented setting to raise the tool-call limit. Keep the default budget and let Claude call again to continue. |
| Cursor | We know of no documented setting to raise the tool-call limit. Keep the default budget and let Cursor call again to continue. |
| Other clients | Many clients use the MCP SDK's default 60-second request timeout. Keep the default budget unless your client allows longer calls; then set `VERIFYFLOW_TIME_BUDGET_SECONDS` about 15 seconds below that limit. |

`verify_email` uses the same budget. If your account's per-minute limit is already in use, it returns a
`time_budget` error (nothing sent, nothing charged) instead of waiting past the client's limit.

## Retries and repeat charges

Every check carries an idempotency key. VerifyFlow returns the stored result for a repeated key within 30 days of
the original check, with no new check and no new charge. Outside that, a check is new and charged:

- `fresh: true` or a new key always starts a new check.
- A key (or `batch_id`) used again more than 30 days after the original check starts a new check.
- Default keys are per UTC day: the same address on the next UTC day is a new check. Use a `batch_id` for work
  that may run past midnight UTC.

- **Default:** the key is the address plus the current UTC day. The same address on the same day, through either
  tool, returns the earlier result, even after a timeout where the client never saw a response.
- **`fresh: true`** forces a new check, charged unless the result is UNKNOWN.
- **`batch_id`** (`verify_emails`) or **`idempotency_key`** (`verify_email`) sets the scope yourself.
- A repeated result is marked `idempotent_replay: true`, with `replay_source`:
  - `session_cache`: served by this MCP server from earlier in the session, with no API call.
  - `api`: replayed by VerifyFlow.

  Either way `credits_consumed` is 0, and `credits.replayed_already_charged` counts these results in batch totals.
- Addresses are matched as written after trimming and removing `<…>`, with case kept. `Jane@` and `jane@` are
  separate checks. Within one call, duplicates are detected case-insensitively and checked once.

| Error | What happens | Charged |
|---|---|---|
| No credits (402), invalid key (401), Terms not accepted (428) | The batch stops; the rest are `not_attempted` | no |
| Rate limited (429) | Retried with the same key, honouring `Retry-After` in full | no |
| In progress (409), unavailable (503), server or gateway error (500/502/504), network timeout, malformed response | Retried with the same key, honouring `Retry-After` in full | possibly once (`charge_state: "unknown"`); never twice for the same key within 30 days |
| Invalid address (400) | Reported for that address; the batch continues | no |
| Redirect from the API URL (`unexpected_redirect`) | Not followed, so the API key goes nowhere else; the batch stops. Check `VERIFYFLOW_API_URL` | unknown |
| Idempotency key reused for a different address (`idempotency_key_reused`) | Refused; use a new key | no |

`charge_state: "unknown"` means an earlier attempt may have finished, and been charged, on the server (after a
timeout, a dropped connection, a 500/502/504, a 503 `verification_unavailable` or a malformed response). Such errors report `credits_consumed: null`, not 0. Calling
again with the same key or `batch_id` returns that result without charging again.

Results from this session are reused for at most 29 days from the original check, inside VerifyFlow's 30-day
replay window. A key used after that window counts as a new check.

## Domain checks: limitations

`check_domain` uses VerifyFlow's free DNS check. Read its scores as a rough guide:

- **The domain health score may be understated** (`score_reliability: "limited"`). DKIM is looked up only at the
  `default` selector, and a miss costs 20 points. Most senders use other selectors, so DKIM is reported as
  `status: "inconclusive"` rather than missing.
- **The blacklist is not checked** by the free check and is reported as `checked: false`. The API's
  `overall_score` still averages in a fixed 50/100 for it, so it cannot exceed about 83 and never returns
  "SAFE TO SEND".
- The check looks at DNS only. Use `verify_email` to check whether a mailbox exists. A domain check is never
  permission to send (`permission_to_send: false`).
- **Read `sending_recommendation.status_text` first.** `decision` is passed through exactly as VerifyFlow returns it;
  the other fields say how far to trust it:

  | Situation | `status_text` | `overall_score` | What to do |
  |---|---|---|---|
  | A DNS lookup did not finish (`decision_provisional: true`) | `Check incomplete — retry later` | `null`, `score_withheld_reason: "check_incomplete"` | Retry after 1, 5 and 15 minutes (`retry`). Never treat the domain as unable to receive email. |
  | DNS confirms the domain accepts no email (`score_applicable: false`) | `Does not receive email: …` | `null`, `score_withheld_reason: "confirmed_no_mail"` | Remove the domain from sending lists. |
  | Disposable domain (`decision_basis: "disposable"`) | `DO NOT SEND: disposable …` | as received | A risk policy, not a delivery failure. |
  | Some SPF/DMARC/DKIM lookups did not finish (`score_complete: false`) | `<decision> (Score incomplete)` | lower bound (`score_range.min`) | Never decide from `score_range.max`; retry later for the full score. |
  | Otherwise | the decision | the score (`score_status: "complete"`) | Verify individual addresses before sending. |

- `mail_routing` reports VerifyFlow's mail-acceptance evidence (`verdict` yes / no / maybe / unknown, `dns_status`,
  `basis`, `retryable`). Only `verdict: "no"` means the domain cannot receive email.
- Free checks are limited per client IP address (currently 20 per minute and 200 per day), shared by everything on
  the same network. This server paces them (10 per minute by default) and, after a daily-limit answer, stops sending
  until 00:00 UTC. Errors: `rate_limited` (retry after `retry_after_seconds`), `daily_limit_reached` (not retryable
  until 00:00 UTC), `busy`, `guest_paused`, and `local_rate_limited` (refused by this server's pacer; nothing sent).

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `VERIFYFLOW_API_KEY` | none | Required for `verify_email` and `verify_emails`; not needed for `check_domain`. |
| `VERIFYFLOW_DOMAIN_CHECKS_PER_MINUTE` | 10 | 1–20. Pace of free `check_domain` calls from this process. |
| `VERIFYFLOW_TIME_BUDGET_SECONDS` | 45 | 10–3600. See the client guidance above. |
| `VERIFYFLOW_MAX_PER_MINUTE` | 50 | 1–60. The API allows 60 per minute per account; the default leaves headroom for the app. |
| `VERIFYFLOW_MAX_CONCURRENCY` | 5 | 1–5, the API's per-account limit. |
| `VERIFYFLOW_TIMEOUT_MS` | 60000 | Per HTTP request. |
| `VERIFYFLOW_EMAIL_DEADLINE_MS` | 180000 | Upper bound per address, retries included. |
| `VERIFYFLOW_API_URL` | VerifyFlow production API | Must be https (http only for localhost). For testing. |

## Privacy and security

- The API key is sent only in the `X-API-Key` header, only over https, and only to the configured API. It is never
  logged, never returned in a tool result and never included in an error message. `check_domain` does not send it.
- IP addresses of VerifyFlow's verification infrastructure are removed from every verification result.
- stdout carries only MCP protocol messages. Diagnostics go to stderr.
- Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Glama listing

VerifyFlow B2B MCP is listed on [Glama](https://glama.ai/mcp/servers/Abhi05555/verifyflow-mcp), where you can
browse its tools and see its quality score. Install and run it locally as described under [Install](#install).

## Development

```bash
npm ci
npm test                 # build + unit, in-process MCP and stdio end-to-end tests (mocked API, no credits)
npm run check:release    # metadata, package contents, secret and IP scan
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/list
```

Built on the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). It serves both 2025-era clients and
2026-07-28 clients.

## License

The source code in this repository, the VerifyFlow B2B MCP wrapper, is released under the [MIT License](LICENSE).
The license covers this repository only. Use of the VerifyFlow service and API is governed by the
[VerifyFlow Terms](https://veriflowb2b.com/terms), and the VerifyFlow name and logo are not licensed.
