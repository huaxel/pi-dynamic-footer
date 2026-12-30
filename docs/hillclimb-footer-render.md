# Hillclimb: footer render throughput

**Metric:** `renderFooter(input, 120)` throughput, ops/s, higher is better.
**Target:** at least 2x baseline on the full realistic workload.
**Host/runtime:** macOS (Darwin), Node v26.15.1, shared machine with load average
~2.5-4 and other `pi`/Rex processes running during measurements.

## Workload and measurement

`scripts/bench-footer-render.ts` renders a fixed footer input with every segment
enabled, active Claude quota bars plus Mistral/Codex extras, streaming TPS,
context gauge, git diff, 120 columns, and an ANSI-emitting theme. Warmup is 2,000
renders; the command below reports median, min, max, and spread.

```sh
node --import ./tests/resolve-hook.mjs scripts/bench-footer-render.ts --samples=9 --iters=30000
```

A `--contrast` run (only the model segment) is ~35x faster, confirming the
benchmark responds to real work changes.

Wall-clock runs were very noisy on the shared host, so the final interleaved A/B
comparison also used process CPU time (`process.cpuUsage`) reported by the same
script. Variants were measured interleaved in one shell session by swapping only
`lib/footer-engine/layout.ts`:

- `head`: committed layout before this climb
- `round1`: skip `truncateToWidth` when the quota line already fits
- `round2`: track part widths in `assembleLine` and reuse them in `defaultAssembler`
- `round3`: cache ANSI-aware widths of stable segment strings in a bounded map
- `round4`: precompute renderer entries and skip empty segment writes

## Results

| Round | Hypothesis and change | Before -> after | Noise | Guardrails | Verdict |
|---|---|---|---|---|---|
| 0 | Baseline: committed `layout.ts` | full wall median ~21.5k ops/s (runs: 22.9k, 21.5k, 20.9k); contrast ~0.8M ops/s | wall spread ~17% | baseline tests green before sibling dependency drift | Baseline recorded |
| 1 | `usageBars` line already fit width, yet `defaultAssembler` always called `truncateToWidth`, which dominated the profile (4,562 samples). Skip truncation when `visibleWidth(line3) <= width`. | wall median ~21.5k -> ~167k ops/s (~7.8x); CPU interleaved ~13.4k -> ~64.3k ops/s | wall spread ~22%; CPU spread high under host load | typecheck green; footer tests green | **Keep** |
| 2 | `assembleLine` rescanned full joined lines with `visibleWidth` on every drop and `defaultAssembler` rescanned assembled lines for padding/filtering. Precompute each part width, track line width incrementally, return width with the assembled line, and reuse it for padding. | wall median ~167k -> ~192k ops/s (~1.15x, ~8.9x baseline); CPU interleaved ~64.3k -> ~107.6k ops/s (~1.7x) | wall spread ~11-47%; CPU spread high; direction consistent in both interleaved cycles | typecheck green; 205 non-drifted tests green; footer/observability/hardening tests green | **Keep** |
| 3 | Most footer segments are unchanged between ticks, yet each render rescans the same ANSI strings with `visibleWidth`. Add a bounded 512-entry cache for segment/separator widths. | wall median ~112k -> ~129k ops/s (~1.15x, ~6x baseline in this run); CPU interleaved ~108.5k -> ~128.9k ops/s (~1.19x) | wall spread ~20-25%; CPU spread ~32-44%; direction consistent in both interleaved cycles | typecheck green; 77 targeted tests green; full suite 215 green after test adaptation commit | **Keep** |
| 4 | `renderFooter` rebuilt `Object.entries(builtinRenderers)` every call and wrote empty strings for disabled segments. Precompute entries and skip empty writes. | CPU interleaved round3 ~248k -> round4 ~230k ops/s (cycle 1 regressed 274k -> 207k; cycle 2 improved 222k -> 253k); wall cycle 1 regressed, cycle 2 improved | spread 36-100%, result inside noise floor and inconsistent | typecheck green; 77 targeted tests green | **Revert** |

CPU interleaved medians: `head` ~13.4k ops/s, `round1` ~64.3k ops/s, `round2` ~107.6k ops/s, `round3` ~128.9k ops/s. Round 4 was inside the noise floor and reverted.
The final target (2x baseline) is exceeded by a wide margin.

## Guardrail note

Earlier in the climb, the sibling checkout `../pi-provider-usage-fetcher` had
uncommitted changes making `resolveCursorCookieHeader` async and mapping 401
errors to `auth-expired`, which broke two existing tests here. The test
adaptations are now committed (`4b3a343`); full `npm test` passes (215 tests) and
`npm run typecheck` passes.

## Evidence

- Benchmark: `scripts/bench-footer-render.ts`
- Changed source: `lib/footer-engine/layout.ts`
- Log: `docs/hillclimb-footer-render.md`
