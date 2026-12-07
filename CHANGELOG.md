# Changelog

## [Unreleased]

### Added

- Quota bars can come from provider response headers. Pi fires
  `after_provider_response` for every provider response, and Anthropic publishes
  subscription windows (`anthropic-ratelimit-unified-*`) there on claude.ai
  logins, so those windows now replace the polled reading when they are newer —
  no extra request, and no polling endpoint to be throttled by. API-key accounts
  publish no unified headers, so they keep using the polled source instead of
  showing a fabricated 0%.
- A window burning faster than it refills shows when it runs out
  (`Week━━─75% ↻ 84h ▼28h`). It needs the window's length and reset time, which
  the shared fetcher now reports.
- `PI_OBS_PROVIDER_HEADERS=1` appends the rate-limit header names each provider
  response carried to `observability/provider-headers.log` — names only, no
  values. It answers whether a provider publishes quota on the transport at all.
- `PI_OBS_CODEX_SOURCE=app-server` reads Codex usage through the local `codex`
  CLI, which also reports the credit balance and banked rate-limit resets; the
  bars show the banked count as `⟲2`. Opt-in, because it spawns a process, and
  the CLI source gets its own cache entry so the two never mix.

## [0.8.0] - 2026-12-06

### Added

- Project settings can remove individual global provider aliases with `null`.
  Removals survive footer settings saves and leave built-in mappings available.

## [0.7.3] - 2026-12-06

### Fixed

- `PI_OBS_SHOW_FULL_PATH=1` no longer ends up in a settings file. The override was
  merged into the loaded config, so the next `/footer toggle` or settings edit
  saved it as if the user had chosen it — and in a project it was written into
  that project's file. The pin is now applied when rendering and never persisted;
  `/footer path` says so when the session is pinned.

## [0.7.2] - 2026-12-06

### Fixed

- A save made inside a trusted project no longer replaces its
  `.pi/observability/settings.json` with the whole merged config. The footer
  writes back only what that project changes, so the file stays an override and
  keeps following global settings it never mentioned. A segment flipped by a
  `preset` and then flipped back by hand is still recorded, since reloading
  without it would restore the preset's value. Removing an inherited provider
  alias remains unexpressible in an override, and the README says so.

## [0.7.1] - 2026-12-06

### Changed

- The release workflow pins `actions/checkout` and `actions/setup-node` to reviewed commits. The job that mints the npm token no longer runs whatever a mutable major tag points at, and CI uses the same pins.
- Publishing now runs a verification job first (`npm ci`, typecheck, tests, clean tree, advisories), refuses to republish a version that already exists, names the package when no trusted publisher can match, and waits for the published tarball to be downloadable before the run reports success. A 404 behind `latest` used to look like a green release.
- The host packages are pinned as dev dependencies, so typecheck and tests run against the version users actually have rather than whatever a `>=0.80.0` peer range happened to resolve months ago. This surfaced one type drift: `pi-tui` returns readonly rows from `Component.render`.

Earlier versions predate this file.
