# Changelog

## [0.11.2] - 2026-12-31

### Changed

- Update Pi host dev dependencies to 1.12.0 so the release audit no longer flags vulnerable transitive packages.

## [0.11.1] - 2026-12-31

### Fixed

- With a virtual model such as a blended provider pool selected, the provider segment and quota bar now follow the physical provider that answered the latest response instead of the router id. The bar refreshes when a response arrives from a different provider.

## [0.11.0] - 2026-12-30

### Fixed

- Quota bars clear a previous fetch error when newer response-header windows arrive, and registry API keys are forwarded to configured extra providers.
- `PI_CODING_AGENT_DIR` tilde paths resolve consistently for settings and quota credentials.
- File storage removes temp files after failed writes and serializes stale lock recovery.
- The footer keeps running token and cost totals instead of rescanning every completed turn each frame; disabling the custom footer now explains that pi's default footer is restored.

### Changed

- Requires `@juanbenjumea/pi-provider-usage-fetcher` 0.9.0 for the built-in providers documented in the README.

## [0.10.0] - 2026-12-25

### Added

- Quota bars for dl and Vercel AI Gateway. dl meters the weekly shared budget from the key written by `dl login`; Vercel meters the Token Pass and 5-hour windows from AI Gateway credits, with the credit balance in `/usage`.

### Changed

- Requires `@juanbenjumea/pi-provider-usage-fetcher` 0.6.0 for the new fetchers; Vercel uses the short footer tag `vg`.

## [0.9.1] - 2026-12-21

### Fixed

- Mistral Vibe usage bars pick up the credential fallbacks and OIDC support in
  `@juanbenjumea/pi-provider-usage-fetcher` 0.5.0. The dependency now requires
  `^0.5.0`, so a stale `auth.json` key no longer leaves the `vibe` row at
  `HTTP 401`.

## [0.9.0] - 2026-12-08

### Added

- `/usage` shows every quota window for the active provider and configured
  extras, with reset times, pace, data source, and plan or credit details.
- Quota bars use Anthropic's rate-limit response headers on claude.ai logins
  when they are newer than the polled reading. API-key accounts keep using the
  polled reading.
- Bars show when a window will run out if it is being used faster than it
  resets (`Week━━─75% ↻ 84h ▼28h`).
- `PI_OBS_PROVIDER_HEADERS=1` logs the rate-limit header names (not values) of
  each provider response to `observability/provider-headers.log`.
- `PI_OBS_CODEX_SOURCE=app-server` reads Codex usage through the local `codex`
  CLI, adding credit balance and banked resets (`⟲2`).

### Fixed

- After a rate limit, timeout, or server error, quota refresh for that provider
  waits 10, 20, then 30 minutes instead of retrying every five minutes.
  Overlapping refreshes share one request.
- The disk-cache test no longer depends on whether the host has Claude credentials.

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
