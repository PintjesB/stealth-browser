# stealth-browser

Reusable Patchright-based stealth browser service with a small HTTP API.

## Endpoints

- `GET /health`
- `POST /scrape`
- `POST /context/clear`

## Security defaults

- Rootless runtime image
- Distroless runtime image
- Chromium sandbox enabled by default
- Publish only from `main` and `v*` tags
- Secret scanning and image scanning in CI

## Environment

- `HOST` default: `0.0.0.0`
- `PORT` default: `7332`
- `CONTEXTS_DIR` default: `$HOME/.stealth-browser/browser-contexts`
- `BROWSER_CHANNEL` default: `chrome`
- `BROWSER_LOCALE` default: `en-US`
- `BROWSER_TIMEZONE` default: `UTC`
- `PATCHRIGHT_NO_SANDBOX` default: disabled
- `CONTEXT_IDLE_TTL_MS` default: `600000`
- `CONTEXT_SWEEP_INTERVAL_MS` default: `60000`
- `BROWSER_WARMUP_ON_START` default: disabled

## Local use

```bash
npm ci
npm run install-browser
./.github/scripts/install_git_hooks.sh
./.github/scripts/run_local_gate.sh
node stealth-server.js
```

Health check:

```bash
curl http://127.0.0.1:7332/health
```

## Container

Build:

```bash
docker build -t stealth-browser:test .
```

Run:

```bash
docker run --rm -p 7332:7332 -e BROWSER_WARMUP_ON_START=1 stealth-browser:test
```

## Verification

```bash
python3 .github/scripts/scan_secrets.py --tree --history
node --check stealth-server.js
npm audit --package-lock-only --omit=dev --audit-level=high
```

## Notes

- `POST /scrape` accepts `url`, optional `actions`, optional `timeout`, and optional `full_html`.
- `POST /context/clear` accepts `domain`.
- Use one server per `CONTEXTS_DIR`. On startup the server removes Chrome's `SingletonLock`,
  `SingletonCookie` and `SingletonSocket` from every profile in it, so that profiles left by a
  killed container can be opened again. Cookies and other profile data are kept. Sharing the
  directory between running servers can corrupt profiles.
- Requests that fail with a 5xx status are logged to stderr with the endpoint, domain and error.
- A scrape whose browser crashes is retried once, unless it already clicked or typed. A browser
  that stops responding is killed and the request gets a 504, so the next request starts fresh.
- `GET /health` keeps `status: "ok"` while the server runs. `failing_domains` lists the domains
  whose latest scrape failed with a 5xx status, with the error, time and number of failures in a row.
- Prefer digest-pinned image references in downstream deployments.
- The local git hooks run a fast secret scan on `pre-commit` and the local gate on `pre-push`.

## Before making this repository public

GitHub makes existing Actions logs public when repository visibility changes.
On Windows PowerShell, run `.\\.github\\scripts\\purge_actions_logs.ps1` for a safe dry run
and `.\\.github\\scripts\\purge_actions_logs.ps1 -Delete` for permanent cleanup.
On Linux and Git Bash with `gh` available, run
`bash .github/scripts/purge_actions_logs.sh --dry-run` and then
`bash .github/scripts/purge_actions_logs.sh --delete`.
Both require an authenticated GitHub CLI with Actions write permission. This permanently deletes
historical completed-run logs. Check for remaining artifacts, PR attachments,
and sensitive content before changing visibility. The script does not change
repository visibility.
