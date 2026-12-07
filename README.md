# pi-dynamic-footer

A configurable live footer for [pi](https://github.com/earendil-works/pi). It replaces pi’s default footer with context usage, model/thinking level, TPS, token and cost tracking, cache ratio, git status, and subscription quota bars.

## Install

```bash
pi install npm:@juanbenjumea/pi-dynamic-footer
```

## Commands

| Command | Action |
|---|---|
| `/footer` or `/footer menu` | Open the footer action menu |
| `/footer toggle` | Show or hide the footer (remembered across sessions) |
| `/footer path` | Toggle folder name or full path |
| `/footer settings` | Configure segments, presets, and context zones |
| `/footer switch <query>` | Move to the matching model whose provider has the most allowance left |

The footer is enabled by default and replaces pi’s default footer. It adapts to narrow terminals by dropping lower-priority segments first.

## Quota bars

Quota bars are shown when provider credentials are available. Supported providers:

- Claude / Claude Max
- OpenAI Codex
- OpenCode Go
- ClinePass
- Umans
- GitHub Copilot
- Google Gemini
- Kimi Coding
- Synthetic
- z.ai / GLM
- Cursor
- CommandCode
- Openference

Providers none of the above covers — OpenRouter, DeepSeek, Hugging Face, xAI,
MiniMax, Moonshot, Antigravity, and the rest of CodexBar's catalogue — are
fetched through the [CodexBar CLI](#codexbar-integration) when it is installed.

API keys normally come from pi’s `auth.json`; providers also support their documented environment variables. Cursor and CommandCode subscription usage requires a browser session cookie in `quota-sessions.json`, not an API key. OpenCode Go account rotation is provided by [`@juanbenjumea/pi-multi-opencode-go`](https://www.npmjs.com/package/@juanbenjumea/pi-multi-opencode-go).

## Configuration

Use `/footer settings` to configure these segments:

`modelThink`, `provider`, `runtime`, `pwd`, `git`, `contextUsage`, `contextProgress`, `contextPercentage`, `contextNumbers`, `tokens`, `tps`, `cost`, `cache`, `turnCount`, and `usageBars`.

Presets:

- **minimal** — model and essential context information
- **standard** — balanced default layout
- **verbose** — all segments, including TPS and turn count
- **performance** — model, context, TPS, and cost

Quota bars prefer what the provider published on its latest response when that is
newer than the polled reading: Anthropic sends subscription windows on
`claude.ai` logins as `anthropic-ratelimit-unified-*` headers, which pi hands to
extensions through `after_provider_response`. A window spending faster than it
refills also shows when it runs out (`Week━━─75% ↻ 84h ▼28h`).

Set `PI_OBS_PROVIDER_HEADERS=1` to append the rate-limit header names each
provider response carried to `observability/provider-headers.log` (names only,
never values) when checking whether a provider publishes quota this way.

On Codex, `PI_OBS_CODEX_SOURCE=app-server` reads usage through the local `codex`
CLI instead of the HTTP endpoint. That answer also carries the credit balance and
the banked rate-limit resets, which the bars show as `⟲2` — two full resets sitting
unused. It is opt-in because it spawns a process.

Context thresholds default to 70% (expert) and 85% (warning). The expert threshold cannot exceed the warning threshold.

Set `PI_OBS_SHOW_FULL_PATH=1` to show the full home-relative working-directory path.
It applies to the session only: the footer renders it without touching your saved
setting, and `/footer path` still reports the value that is stored for next time.

### Provider aliases

A pi extension can register a provider id the footer does not know, which would
leave that provider with no quota bar at all. Add it to `providerAliases` in
`~/.pi/agent/observability/settings.json` — or
`$PI_CODING_AGENT_DIR/observability/settings.json` when that is set — and point
it at a provider the footer can meter:

```json
{
  "providerAliases": { "my-claude": "claude", "some-acp-agent": "mistral" }
}
```

Keys are pi provider ids, matched exactly after trimming and lowercasing — never
by prefix. Values name either a shared-fetcher provider (`claude`, `codex`,
`mistral`, `zai`, …) or a CodexBar id. Your entries are applied before the
built-in ones (`claude-code` → `claude`, `vibe`/`vibe-acp` → `mistral`), so a
mapping of your own wins, including over those defaults. A value naming nothing
meterable is not rejected at load: the bar reports the fetcher's error instead of
vanishing. `/footer settings` does not edit this map — it is a record, not a
toggle.

### Project settings

A repository can carry its own footer config in `.pi/observability/settings.json`.
It holds **overrides**, not a whole config: only the keys it sets are taken, so a
project that wants TPS here and nowhere else says exactly that:

```json
{ "segments": { "tps": true }, "preset": "standard" }
```

Segments merge key by key, provider aliases add to the global ones, and context
zones inherit unless overridden — a project `expert` above the inherited
`warning` is clamped down to it. A `preset` applies first, so an explicit
`segments` entry beside it wins. `/footer settings` edits the file that governs
the session and says so when that is the project file, so a change never looks
global when it is not. An edit in a project writes back **only what that project
changes**, so its file stays a delta and keeps following global changes it never
mentioned.

To remove a global alias in one project, set its value to `null` in the project
file, for example `{"providerAliases":{"my-claude":null}}`. The removal survives
footer settings edits and later global alias changes. It only removes the global
settings entry: built-in provider mappings still apply. In the global file,
`null` is ignored.

The file is read only when pi trusts the project: `ctx.isProjectTrusted()` covers
saved decisions, `defaultProjectTrust`, and `--approve`. A cloned repository
therefore cannot reshape your footer on its own, and trust is only resolved at
all when the project carries pi's own protected resources. An unreadable project
file is ignored — the global config stays in charge rather than the footer
losing its settings to a half-written file.

### Tracking more than the active provider

The usage bar reports the provider of the selected model: that is the meter the
session is spending. Other providers are not fetched or shown unless you ask
for them.

`PI_OBS_USAGE_PROVIDERS=auto` adds every provider pi holds a credential for,
detected from its auth store, plus every provider enabled in
[CodexBar](#codexbar-integration) — which is how providers whose credential
lives only in CodexBar (a browser cookie, an OAuth file) get a bar without
touching pi's auth store:

```
codex 5h━━─58% ↻ 4d6h ▸ mistral Month───1% ▸ Vibe━──45% ↻ 7d9h
```

A comma-separated list adds exactly those providers instead (pi provider ids or
aliases, e.g. `mistral,grok`). `none` — or leaving it unset — keeps the footer to
the active provider alone.

Detection cannot see credentials that live outside the auth store (Grok's CLI
login, Gemini OAuth files, web sessions) unless CodexBar is installed and has
the provider enabled, and a detected provider whose fetch fails is dropped: an
automatic guess should cost nothing when it is wrong. An explicitly listed
provider keeps its error — a name neither backend recognizes shows
`unknown provider` — so a missing bar is never ambiguous.

Each window keeps its own label (`mistral Vibe━──45%`), and a provider whose
fetch fails shows the error (`mistral HTTP 401`) instead of a blank segment. A
window at 0% is left out — an empty bar reads as a rendering fault — unless
every window of that provider is empty.

### Switching to the model with headroom

`/footer switch <query>` ranks the models pi says are usable by how much of their
provider's allowance is left, and switches to the best one. `/footer switch sonnet`
answers "run Sonnet, but on the account that can afford it".

- `<query>` is a case-insensitive substring of `provider/id`, so `sonnet`,
  `mistral`, and `claude/sonnet-4-5` all work. Leave it empty to rank everything.
- `--dry-run` prints the ranking instead of switching. `--exclude=provider` drops
  a provider; repeat the flag to drop more.
- Order is: most remaining allowance, then cheapest per million tokens, then
  `provider/id`. Two models of one provider share an allowance, so the cheaper of
  the two wins; a model that publishes no cost sorts after ones that do.
- Ranking is per provider, at the tightest window, read once per provider through
  the same cache the footer uses — so a preview and the switch that follows it
  agree.
- A provider with no reading is never guessed at. Those appear as `No meter:` (or
  `Skipped (no reading):` with the reason) rather than entering the ranking.

## CodexBar integration

[CodexBar](https://codexbar.app) is a usage tracker for ~110 providers. When its
CLI (`codexbar`) is on `PATH`, the footer uses it as a **fallback** for providers
the shared fetcher does not implement — `openrouter`, `deepseek`, `huggingface`,
`xai`, `minimax`, `antigravity`, `venice`, and the rest of pi's provider list.

Implicit use follows CodexBar's own enable switches: a provider shows a bar when
you enabled it in CodexBar (or when you name it in `PI_OBS_USAGE_PROVIDERS`),
and `PI_OBS_USAGE_PROVIDERS=auto` adds every enabled provider. An unwatched
provider stays silent rather than growing an error bar — running a plain OpenAI
API model must not report "admin key required" for an organization meter you
never asked for.

| Variable | Effect |
|---|---|
| `PI_OBS_USAGE_SOURCE=auto` (default) | Shared fetcher when it supports the provider, CodexBar for enabled ones |
| `PI_OBS_USAGE_SOURCE=builtin` | Never run CodexBar; unknown providers stay unknown |
| `PI_OBS_USAGE_SOURCE=codexbar` | Prefer CodexBar's numbers, keep the shared fetcher as insurance |
| `PI_OBS_CODEXBAR_BIN` | Absolute path to the CLI when it is not on `PATH` |

For Pi's `claude-code` provider, enable **Claude** in CodexBar to show its quota
as the active bar. In `auto` mode the footer prefers CodexBar for this provider
because Claude Code manages its own login, which can differ from Pi's Anthropic
login. If CodexBar is unavailable or has no reading, the footer tries its built-in
Claude fetcher, which may use a different account.

Pi's `vibe` provider — the Mistral Vibe ACP extension — is metered as `mistral`,
because the two share one Mistral account and the fetcher reports both of that
account's monthly budgets. A Vibe session needs no `PI_OBS_USAGE_PROVIDERS`
entry: it shows `mistral Vibe───10%`, the allowance ACP sessions draw from. The
same account's API allowance appears beside it (`mistral Month───1% ▸ Vibe━──45%`)
once it has usage; an untouched window stays hidden like any other.

CodexBar supplies the windows, the labels it shows in its own app, and the
reset countdown. Providers that report credits instead of percentages
(OpenRouter) become a used/total bar. A provider CodexBar fails on reports its
own message (`zed Zed editor login requires macOS.`), and providers CodexBar
does not know never start a process.

It is a fallback because it is not a superset: several of its sources are
macOS-only web flows (`mistral`, `zai`, `grok`, `perplexity` answer "requires web
support" on Linux) where the shared fetcher reads the provider's real API. Bars
are read from `codexbar usage --provider <id> --format json`; the bulk
`--provider all` is never used, since it takes ~30s and the footer refreshes
every five minutes.

A snapshot read through CodexBar is written to
`<agent dir>/observability/cache/quota-<provider>.json` and reused for five
minutes, so a second pi session — or the same one after a restart — does not
spawn the CLI again for numbers it already has. A refresh from the periodic tick
writes through the cache rather than reading it. Failures are never cached, so a
provider that timed out is retried on the next tick instead of being pinned for
the full window; deleting the directory is always safe.

## Development

```bash
npm test
npm run typecheck
```

### Releasing

Bump `version` in `package.json`, add that version's `## [x.y.z]` section at the
top of `CHANGELOG.md`, commit both, then tag `vX.Y.Z` and push the tag. The tag
runs `publish.yml`, which verifies the tree first, refuses to republish a version
that already exists, and does not report success until the published tarball is
actually downloadable. Both CI and the release fail when the changelog's newest
heading and the manifest disagree, so a release cannot ship notes nobody sees.

A tag push is the only path that publishes a new version. `workflow_dispatch`
exists for a tag whose push run died before npm accepted the tarball, and it must
be started on that tag (`Use workflow from: vX.Y.Z`), not on a branch: npm
provenance records the ref the run started from, so a dispatch from a branch would
publish the tag's tree while attesting the branch's commit. The verify job fails
when the run's ref is not `v` plus the manifest version, which covers both that
mistake and a tag placed on a tree whose version differs. Dispatching a version
npm already has stops at the republish guard: published versions are immutable, so
neither a re-dispatch nor a re-run of the failed job can succeed, and only a new
version can.

One release at a time. A second agent tagging the same package minutes later
publishes a version the first session never saw; the republish guard catches an
identical version, not a competing one.

After a release, `npm run verify:published` downloads the tarball for the current
version and compares it file by file against a local `npm pack`. Compare contents,
not digests: the tarball is gzipped by whatever runs `npm publish` (the CI runner),
so the same contents compress to different bytes and different shasums. A digest
mismatch with identical contents is expected; a content mismatch is a real problem.

## Privacy

Usage data stays in memory and is not written to disk. Only footer settings are stored under `~/.pi/agent/observability/` (or `$PI_CODING_AGENT_DIR/observability/`). Authenticated requests use fixed HTTPS provider endpoints.

If `settings.json` cannot be parsed, the footer starts on defaults and tells you at session start; the unreadable file is copied to `settings.corrupt-<epoch>.json` beside it, so a mistyped edit stays recoverable.

## License

MIT
