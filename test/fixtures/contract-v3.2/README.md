# Contract v3.2 fixtures (`POST /guest-check`)

Real responses from the VerifyFlow production backend (mail-acceptance contract v3.2), captured on 2026-12-28 against a fake DNS zone. Every domain is under the reserved `.test` TLD, and the only IP address is a documentation address. `SHA256SUMS.txt` records their hashes; the files must not be edited.

- `guest-check-mail-acceptance.json`: 11 domains, keyed by domain, each a response body.
- `guest-check-v3.2-acceptance.json`: 8 cases, keyed by case, each `{ http_status, request, response }`.

`test/contract-v3.2.test.ts` runs all 19 through `shapeDomainCheck` and the `check_domain` tool.
