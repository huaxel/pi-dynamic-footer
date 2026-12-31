# pi-dynamic-footer

A configurable footer for [pi](https://github.com/earendil-works/pi). It replaces the default footer and shows context usage, model and thinking level, tokens per second, token and cost totals, cache ratio, git status, and subscription quota bars.

## Install

```bash
pi install npm:@juanbenjumea/pi-dynamic-footer
```

## Commands

| Command | Action |
|---|---|
| `/footer`, `/footer menu` | Open the action menu |
| `/footer toggle` | Enable or disable the custom footer; disabling restores pi's default footer (persisted) |
| `/footer path` | Toggle folder name / full path (persisted) |
| `/footer settings` | Configure segments, presets, and context thresholds |
| `/footer switch <query>` | Switch to the matching model with the most quota left |
| `/usage` | Show all quota windows, reset times, pace, source, and plan or credit details |

On narrow terminals, lower-priority segments are dropped first.

## Segments and presets

Segments: `modelThink`, `provider`, `runtime`, `pwd`, `git`, `contextUsage`, `contextProgress`, `contextPercentage`, `contextNumbers`, `tokens`, `tps`, `cost`, `cache`, `turnCount`, `usageBars`.

| Preset | Shows |
|---|---|
| `minimal` | Model and context |
| `standard` (default) | All segments except TPS and turn count |
| `verbose` | All segments |
| `performance` | Model, provider, context, TPS, cost |

Context thresholds default to 70% (expert) and 85% (warning). Expert cannot exceed warning.

## Quota bars

By default the footer shows quota for the active model's provider only. When the active model is virtual (for example a blended pool), the provider segment and quota bar follow the physical provider that answered the latest response.

Built-in providers: Claude, OpenAI Codex, OpenCode Go, ClinePass, Umans, GitHub Copilot, Google Gemini, Kimi Coding, Mistral Vibe, Grok, Synthetic, z.ai/GLM, Cursor, CommandCode, Openference, dl, Vercel AI Gateway, Antigravity, Fireworks, OpenDesign, RouterPlus. The dl bar reads the key written by `dl login` (or `DL_API_KEY`) and shows the weekly shared budget; the Vercel bar reads `GET /v1/credits` and shows the Token Pass and 5-hour windows. Other providers (OpenRouter, DeepSeek, MiniMax, and more) are read through [CodexBar](#codexbar) when it is installed.

Credentials come from pi's `auth.json` or each provider's documented environment variables. dl reads `${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json` or `DL_API_KEY` (optional `DL_BASE_URL`); Vercel AI Gateway reads its `auth.json` entry, `AI_GATEWAY_API_KEY`, or `VERCEL_OIDC_TOKEN`. Cursor and CommandCode need a browser session cookie in `<agent dir>/quota-sessions.json` (override with `PI_QUOTA_SESSIONS_FILE`). OpenCode Go account rotation is provided by [`@juanbenjumea/pi-multi-opencode-go`](https://www.npmjs.com/package/@juanbenjumea/pi-multi-opencode-go).

If a provider's latest response carries newer quota data than the last poll, the footer uses it (currently Anthropic, for claude.ai logins). When a window is being used faster than it resets, the bar shows the projected time until it runs out: `Week━━─75% ↻ 84h ▼28h`.

Windows at 0% are hidden unless all of a provider's windows are at 0%. A failed fetch shows the error, e.g. `mistral auth-expired`.

Quota refreshes every five minutes. After a rate limit (HTTP 429), timeout, or server error, the next refresh for that provider waits 10, then 20, then 30 minutes; a successful reading resets this.

### Extra providers

`PI_OBS_USAGE_PROVIDERS` adds bars for providers other than the active one:

| Value | Effect |
|---|---|
| unset, `none` | Active provider only |
| `auto` | Every provider with a credential in pi's auth store, plus every provider enabled in CodexBar. Failed fetches are hidden. |
| `mistral,grok` | Exactly these providers (ids or aliases). Failed fetches show their error. |

```
codex 5h━━─58% ↻ 4d6h ▸ mistral Month───1% ▸ Vibe━──45% ↻ 7d9h
```

`auto` cannot detect credentials stored outside pi's auth store (Grok CLI login, Gemini OAuth files, web sessions) unless CodexBar has that provider enabled.

### Provider aliases

To meter a provider id the footer does not recognize, map it to one it does in `~/.pi/agent/observability/settings.json` (or `$PI_CODING_AGENT_DIR/observability/settings.json`):

```json
{ "providerAliases": { "my-claude": "claude", "some-acp-agent": "mistral" } }
```

Keys are matched exactly after trimming and lowercasing. Values are a built-in provider (`claude`, `codex`, `mistral`, `zai`, ...) or a CodexBar id. User entries override the built-in aliases `claude-code` → `claude` and `vibe`/`vibe-acp` → `mistral`. Aliases are edited in the file only, not in `/footer settings`.

### Model switching

`/footer switch <query>` ranks models pi reports as available and switches to the first.

- `<query>` is a case-insensitive substring of `provider/id` (`sonnet`, `claude/sonnet-4-5`). Empty ranks all models.
- `--dry-run` prints the ranking. `--exclude=<provider>` removes a provider; repeat for more.
- Sort order: most remaining quota in the provider's tightest window, then lowest cost per million tokens, then `provider/id`. Models without published cost sort last.
- Providers without a quota reading are listed separately and never ranked.

## Project settings

`.pi/observability/settings.json` in a repository overrides the global settings for that project. Only the keys it sets apply:

```json
{ "segments": { "tps": true }, "preset": "standard" }
```

- `segments` merge per key. A `preset` applies first, so explicit `segments` entries take precedence.
- `providerAliases` are added to the global ones. Set an alias to `null` to remove a global alias in this project (built-in aliases still apply). `null` is ignored in the global file.
- Context thresholds are inherited unless set. A project expert threshold above the warning threshold is lowered to match it.
- `/footer settings` edits the project file when one governs the session, says so, and writes only the keys that differ from global.
- The file is read only in projects pi trusts. An unreadable project file is ignored.

## CodexBar

When the [CodexBar](https://codexbar.app) CLI (`codexbar`) is on `PATH`, the footer uses it for providers without a built-in fetcher. Only providers enabled in CodexBar, or listed in `PI_OBS_USAGE_PROVIDERS`, are queried.

| Variable | Effect |
|---|---|
| `PI_OBS_USAGE_SOURCE=auto` (default) | Built-in fetcher where available, CodexBar for other enabled providers |
| `PI_OBS_USAGE_SOURCE=builtin` | Never run CodexBar |
| `PI_OBS_USAGE_SOURCE=codexbar` | Prefer CodexBar, fall back to the built-in fetcher |
| `PI_OBS_CODEXBAR_BIN` | Path to the CLI if not on `PATH` |

Provider notes:

- `claude-code`: enable Claude in CodexBar. In `auto` mode CodexBar is preferred because Claude Code has its own login, which may differ from pi's Anthropic login. Without a CodexBar reading, the built-in Claude fetcher is used and may report a different account.
- `vibe`: metered as `mistral`, since both use one Mistral account. Shows the Vibe budget, and the API budget once it has usage.
- Several CodexBar sources (`mistral`, `zai`, `grok`, `perplexity`) need macOS web support. On Linux, prefer the built-in fetcher for these.

Successful readings are cached in `<agent dir>/observability/cache/quota-<provider>.json` for five minutes and shared across pi sessions. Errors are not cached. The cache directory can be deleted at any time.

## Environment variables

| Variable | Effect |
|---|---|
| `PI_CODING_AGENT_DIR` | Override pi's agent data directory; tilde paths are expanded |
| `PI_QUOTA_SESSIONS_FILE` | Override `<agent dir>/quota-sessions.json` for Cursor and CommandCode cookies |
| `PI_OBS_USAGE_PROVIDERS` | Extra providers to show (see above) |
| `PI_OBS_USAGE_SOURCE`, `PI_OBS_CODEXBAR_BIN` | CodexBar use (see above) |
| `PI_OBS_SHOW_FULL_PATH=1` | Show the home-relative path for this session without changing the saved setting |
| `PI_OBS_CODEX_SOURCE=app-server` | Read Codex usage through the local `codex` CLI. Adds credit balance and banked resets (`⟲2`). Spawns a process. |
| `PI_OBS_PROVIDER_HEADERS=1` | Log rate-limit header names (not values) to `observability/provider-headers.log` |

## Files and privacy

Under `~/.pi/agent/observability/` (or `$PI_CODING_AGENT_DIR/observability/`):

- `settings.json`: footer settings. If it cannot be parsed, the footer uses defaults, reports it at session start, and copies the file to `settings.corrupt-<epoch>.json`.
- `cache/quota-<provider>.json`: CodexBar readings (see above).
- `provider-headers.log`: only with `PI_OBS_PROVIDER_HEADERS=1`.

Other quota data is kept in memory. Authenticated requests go to fixed HTTPS provider endpoints.

## Development

```bash
npm test
npm run typecheck
```

### Releasing

1. Bump `version` in `package.json` and add a matching `## [x.y.z]` section at the top of `CHANGELOG.md`. CI fails if they disagree. Keep the notes to roughly 2-3 rows (about 200 words); `npm run check:release-notes` checks them, and the tracked pre-push hook does too after `git config core.hooksPath .githooks`.
2. Commit, tag `vX.Y.Z`, and push the tag. `publish.yml` verifies the tree, refuses existing versions, and waits until the tarball is downloadable.
3. Run `npm run verify:published` to compare the published tarball with a local `npm pack`. Compare file contents; shasums differ because compression happens on the CI runner.

If a tag's publish run fails before npm accepts the tarball, rerun it with `workflow_dispatch` started from the tag (`Use workflow from: vX.Y.Z`), not a branch, so provenance records the right ref. A version already on npm cannot be republished; bump the version instead. Release one version at a time.

## License

MIT
