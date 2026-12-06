# Changelog

## [0.7.1] - 2026-12-06

### Changed

- The release workflow pins `actions/checkout` and `actions/setup-node` to reviewed commits. The job that mints the npm token no longer runs whatever a mutable major tag points at, and CI uses the same pins.
- Publishing now runs a verification job first (`npm ci`, typecheck, tests, clean tree, advisories), refuses to republish a version that already exists, names the package when no trusted publisher can match, and waits for the published tarball to be downloadable before the run reports success. A 404 behind `latest` used to look like a green release.
- The host packages are pinned as dev dependencies, so typecheck and tests run against the version users actually have rather than whatever a `>=0.80.0` peer range happened to resolve months ago. This surfaced one type drift: `pi-tui` returns readonly rows from `Component.render`.

Earlier versions predate this file.
