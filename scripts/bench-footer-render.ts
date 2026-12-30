// Reproducible hot-path benchmark for renderFooter.
//
// Usage:
//   node --import ./tests/resolve-hook.mjs scripts/bench-footer-render.ts [--samples=9] [--iters=50000] [--contrast]
//
// Primary workload: every segment enabled, active + extra quota bars, streaming
// TPS, context gauge, git diff, 120 columns, ANSI-styled theme.
// Contrast workload: a single model segment, proving the benchmark responds to
// real work changes rather than measuring a constant.

import { performance } from "node:perf_hooks";
import { renderFooter, type FooterInput } from "../lib/footer-engine/index.ts";
import { createDefaultSettings } from "../lib/settings/domain.ts";

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.split("=");
    return [key, value ?? "true"];
  }),
);

const samples = Number(args.get("--samples") ?? 9);
const iters = Number(args.get("--iters") ?? 50_000);
const showContrast = args.has("--contrast");

const theme = {
  fg: (_color: string, text: string) => `\x1b[38;5;244m${text}\x1b[39m`,
} as unknown as FooterInput["theme"];

function makeInput(contrast: boolean): FooterInput {
  const settings = createDefaultSettings();
  if (contrast) {
    for (const key of Object.keys(settings.segments) as Array<keyof typeof settings.segments>) {
      settings.segments[key] = key === "modelThink";
    }
  }
  return {
    model: "anthropic/claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "high",
    runtimeMs: 3_723_000,
    isStreaming: true,
    currentTurnStartTime: Date.now() - 4_000,
    currentTurnFirstTokenTime: Date.now() - 3_500,
    currentTurnUpdateCount: 240,
    lastTurnTps: 42.5,
    totalInputTokens: 125_000,
    totalOutputTokens: 18_500,
    totalCost: 1.27,
    totalCacheRead: 88_000,
    currentTurnOutputTokens: 1_800,
    turnNumber: 14,
    fastModeSupported: true,
    fastModeEnabled: true,
    serviceTier: "priority",
    contextUsage: { tokens: 92_000, contextWindow: 200_000 },
    cwd: "/Users/juanbenjumea/projects/pi-extensions/pi-dynamic-footer",
    showFullPath: true,
    gitBranch: "feature/footer-render-perf",
    gitDirty: true,
    gitDiffAdded: 123,
    gitDiffRemoved: 45,
    settings,
    theme,
    quotaUsage: {
      provider: "Claude",
      plan: "max",
      windows: [
        { label: "5h", usedPercent: 73, resetsIn: "1h 20m" },
        { label: "Week", usedPercent: 41, resetsIn: "3d 4h" },
      ],
      resetCredits: { available: 2 },
      fetchedAt: Date.now(),
    },
    extraUsage: [
      {
        provider: "Mistral",
        windows: [
          { label: "Month", usedPercent: 45, resetsIn: "12d" },
          { label: "Vibe", usedPercent: 12, resetsIn: "12d" },
        ],
        fetchedAt: Date.now(),
      },
      {
        provider: "Codex",
        windows: [{ label: "5h", usedPercent: 22, resetsIn: "2h" }],
        fetchedAt: Date.now(),
      },
    ],
  };
}

function summarize(label: string, input: FooterInput) {
  // Warm up.
  for (let i = 0; i < 2_000; i++) renderFooter(input, 120);

  const cpuValues: number[] = [];
  const wallValues: number[] = [];
  let checksum = 0;
  for (let sample = 0; sample < samples; sample++) {
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    for (let i = 0; i < iters; i++) {
      checksum += renderFooter(input, 120).length;
    }
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(cpuStart);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    cpuValues.push((iters / cpuMs) * 1000);
    wallValues.push((iters / elapsed) * 1000);
  }
  if (checksum < 0) console.log(checksum);
  const summarizeValues = (values: number[]) => {
    values.sort((a, b) => a - b);
    const median = values[Math.floor(values.length / 2)]!;
    const min = values[0]!;
    const max = values[values.length - 1]!;
    const spread = ((max - min) / median) * 100;
    return { median, min, max, spread };
  };
  const cpuStats = summarizeValues(cpuValues);
  const wallStats = summarizeValues(wallValues);
  console.log(
    `${label}: cpu_ops=${cpuStats.median.toFixed(0)} cpu_spread=${cpuStats.spread.toFixed(2)}% wall_ops=${wallStats.median.toFixed(0)} wall_spread=${wallStats.spread.toFixed(2)}%`,
  );
}

summarize("full", makeInput(false));
if (showContrast) summarize("contrast", makeInput(true));
