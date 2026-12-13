# Contributing

Thanks for helping improve VerifyFlow B2B MCP. This repository is the open-source MCP wrapper around the public
VerifyFlow API; the VerifyFlow service itself is not part of it.

## Before you start

- Security problems: do not open an issue. Report them privately as described in [SECURITY.md](SECURITY.md).
- Never paste an API key, a real customer email address or other personal data into an issue, pull request,
  test or log. Use documentation values such as `user@example.com`.
- For anything larger than a small fix, open an issue first so we can agree on the approach.

## Development

Requires Node.js 22 or later.

```bash
npm ci
npm test                 # build + unit, in-process MCP and stdio end-to-end tests (mocked API, no credits)
npm run check:release    # metadata, package contents, secret and IP scan
```

Tests run against a local mock of the API. They need no API key, make no network requests to VerifyFlow and
use no credits. Please keep it that way: new tests must not call the live API.

## Pull requests

- Keep each pull request focused on one change, and add or update tests for behaviour changes.
- `npm test` and `npm run check:release` must pass. CI runs them on Node.js 22, 24 and 26.
- Update `README.md` when you change tools, configuration or behaviour that users see.
- By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
