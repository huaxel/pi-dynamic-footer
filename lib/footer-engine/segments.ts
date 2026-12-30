import { basename } from "node:path";
import { paceOf, type QuotaWindow } from "@juanbenjumea/pi-provider-usage-fetcher";
import { quotaProviderKey } from "../quota-provider.ts";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { SegmentRenderer, FooterInput } from "./types.js";
import {
  fmtDuration,
  fmtTokens,
  shortenPath,
  thinkingColor,
  contextUsageColor,
  rainbowText,
} from "./format.js";

/* ───── Usage bar helpers ───── */

const BAR_FILLED = "━";

/** Provider label for the usage bars: lower-case, hyphenated, unprefixed. */
function providerTag(provider: string | undefined): string {
  const cleaned = (provider ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "quota";
}
const BAR_EMPTY = "─";
const THINKING_ABBR: Record<string, string> = {
  minimal: "min",
  medium: "med",
  xhigh: "xhi",
};

const XHIGH_COLORS: ThemeColor[] = ["error", "warning", "accent", "success", "accent"];

const PROVIDER_SHORT: Record<string, string> = {
  "cline-pass": "cp",
  "opencode-go": "og",
  "opencode": "og",
  "vercel-ai-gateway": "vg",
  codex: "cx",
  claude: "cl",
  umans: "um",
  openai: "oa",
  google: "gl",
  nan: "na",
};

function stripProvider(modelId: string): string {
  const m = modelId.match(/^([a-z][a-z0-9._-]*)[:\/]/);
  if (m) {
    const short = PROVIDER_SHORT[m[1]];
    if (short) return short + ":" + modelId.slice(m[0].length);
  }
  return modelId;
}

function maxQuotaPercent(input: FooterInput): number {
  if (!input.quotaUsage?.windows?.length) return 0;
  const values = input.quotaUsage.windows
    .map((window) => window.usedPercent)
    .filter((value) => Number.isFinite(value))
    .map((value) => Math.max(0, Math.min(100, value)));
  return values.length > 0 ? Math.max(...values) : 0;
}

function quotaColor(usedPercent: number): ThemeColor | null {
  if (usedPercent >= 92) return "error";
  if (usedPercent >= 85) return "warning";
  return null;
}

/** Severity color for quota windows; context usage passes its own zones instead. */
function quotaBarColor(percent: number): ThemeColor {
  if (percent >= 92) return "error";
  if (percent >= 85) return "warning";
  return "success";
}

function renderUsageBar(
  usedPercent: number,
  barWidth: number,
  theme: FooterInput["theme"],
  colorFor: (percent: number) => ThemeColor = quotaBarColor,
): string {
  const safePercent = Number.isFinite(usedPercent) ? usedPercent : 0;
  const safeWidth = Math.max(0, Math.floor(barWidth));
  const clamped = Math.max(0, Math.min(100, safePercent));
  const filled = Math.round((clamped / 100) * safeWidth);
  const empty = safeWidth - filled;

  return (
    theme.fg(colorFor(clamped), BAR_FILLED.repeat(filled)) +
    theme.fg("dim", BAR_EMPTY.repeat(empty))
  );
}

/** Compact time-to-run-out: `45m`, `3h`, `28h`, `2d4h`. */
function fmtEta(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  // Hours stay legible up to two days; "1d4h" reads worse than "28h" for a
  // window that resets tomorrow.
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest > 0 ? `${days}d${rest}h` : `${days}d`;
}

function renderUsageWindow(window: QuotaWindow, theme: FooterInput["theme"]): string {
  const dim = (s: string) => theme.fg("dim", s);
  const { label, usedPercent, resetsIn } = window;
  const bar = renderUsageBar(usedPercent, 3, theme);
  const safePercent = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : 0;
  const pct = safePercent > 0 ? dim(`${Math.round(safePercent)}%`) : "";
  const reset = safePercent > 30 && resetsIn ? dim(` ↻ ${resetsIn}`) : "";
  // Burning faster than the window refills: say when it runs out, not just how
  // much is gone. Only windows that report a length and a reset can be paced.
  const pace = paceOf(window);
  const etaText = pace?.kind === "fast" && pace.runsOutInMs !== undefined
    ? fmtEta(pace.runsOutInMs)
    : "";
  const eta = etaText ? theme.fg("warning", ` ▼${etaText}`) : "";
  return `${dim(label)}${bar}${pct}${reset}${eta}`;
}

/**
 * Windows worth showing.
 *
 * A window at 0% renders as an empty bar with no percentage, which is
 * indistinguishable from a rendering fault and pushes the reader across empty
 * segments: `opencode-go 5h─── ▸ Week─── ▸ Month━──47%`. The reset time is the
 * only signal such a window carries, and it is the one you can already infer
 * from the window label. Zero-usage windows are dropped, except when every
 * window is zero: then one empty bar stays, because "nothing used" is a
 * different fact from "no meter".
 */
export function presentUsageWindows<T extends { usedPercent: number }>(windows: readonly T[]): T[] {
  const metered = windows.filter((window) => Number.isFinite(window.usedPercent));
  const used = metered.filter((window) => window.usedPercent > 0);
  if (used.length > 0) return used;
  return metered.slice(0, 1);
}

/**
 * One provider's allowance as `tag label bar pct ↻reset` groups. A provider
 * with no window and no error is simply not quota-metered, so it renders empty;
 * one that failed renders the error rather than a blank segment.
 *
 * Every window keeps its label, active provider or not: the point of the extra
 * bars is the usage of *that* provider, and `mistral Vibe━──45%` answers "how
 * much of my Mistral allowance is left" while a bare percentage does not.
 */
function renderUsageBars(
  snapshot: NonNullable<FooterInput["quotaUsage"]>,
  theme: FooterInput["theme"],
): string {
  const dim = (s: string) => theme.fg("dim", s);
  const tag = providerTag(snapshot.provider);
  const bars = presentUsageWindows(snapshot.windows).map((window) =>
    renderUsageWindow(window, theme),
  );
  if (bars.length === 0) return snapshot.error ? `${dim(tag)} ${dim(snapshot.error)}` : "";
  // Banked resets are a separate fact from the windows: they say how many full
  // resets are sitting unused, and they expire.
  const banked = snapshot.resetCredits?.available ?? 0;
  const bankedMark = banked > 0 ? theme.fg("accent", ` \u27f2${banked}`) : "";
  return dim(tag + " ") + bars.join(" " + theme.fg("dim", "\u25b8") + " ") + bankedMark;
}

export const builtinRenderers: Record<string, SegmentRenderer> = {
  modelThink(input) {
    const { model, thinkingLevel, fastModeEnabled, serviceTier, theme, quotaUsage } = input;
    const shortLevel = THINKING_ABBR[thinkingLevel] ?? thinkingLevel;
    const text = `${stripProvider(model)}:${shortLevel}`;
    const tier = fastModeEnabled ? theme.fg("accent", ` ⚡${serviceTier ?? "fast"}`) : "";
    if (thinkingLevel === "xhigh" || thinkingLevel === "max") {
      const spectrum = rainbowText(text, (character, index) =>
        theme.fg(XHIGH_COLORS[index % XHIGH_COLORS.length]!, character),
      );
      return spectrum + tier;
    }
    // Override color with quota alert when usage is high
    const maxPct = maxQuotaPercent(input);
    const qColor = quotaColor(maxPct);
    const color = qColor ?? thinkingColor(thinkingLevel);
    return theme.fg(color, text) + tier;
  },

  provider(input) {
    const { provider, theme } = input;
    if (!provider) return "";
    return theme.fg("dim", provider);
  },

  runtime(input) {
    return input.theme.fg("dim", fmtDuration(input.runtimeMs));
  },

  pwd(input) {
    const path = input.showFullPath ? shortenPath(input.cwd) : basename(input.cwd);
    return input.theme.fg("dim", path);
  },

  git(input) {
    const { gitBranch, theme } = input;
    if (!gitBranch) return "";
    const added = Number.isFinite(input.gitDiffAdded) ? Math.max(0, input.gitDiffAdded) : 0;
    const removed = Number.isFinite(input.gitDiffRemoved) ? Math.max(0, input.gitDiffRemoved) : 0;
    const dirty = input.gitDirty === true || added > 0 || removed > 0;
    let text = theme.fg(dirty ? "warning" : "dim", gitBranch);
    if (added > 0) {
      text += ` ${theme.fg("success", `+${added}`)}`;
    }
    if (removed > 0) {
      text += ` ${theme.fg("error", `-${removed}`)}`;
    }
    return text;
  },

  contextUsage(input) {
    const { contextUsage, theme, settings } = input;
    if (!contextUsage || !contextUsage.contextWindow) return "";

    const rawTokens = contextUsage.tokens ?? 0;
    const tokens = Number.isFinite(rawTokens) ? Math.max(0, rawTokens) : 0;
    const max = contextUsage.contextWindow;
    if (!Number.isFinite(max) || max <= 0) return "";
    const pct = Math.min(100, Math.max(0, Math.round((tokens / max) * 100)));

    const zone = contextUsageColor(
      pct,
      settings.contextZones.expert,
      settings.contextZones.warning,
    );
    // Each part is colored on its own: `theme.fg` terminates with a foreground
    // reset, so wrapping a string that already contains styled sub-segments
    // would strip the color from everything after the bar.
    const paint = (text: string) => theme.fg(zone, text);

    let text = paint("c");

    if (settings.segments.contextProgress) {
      // The bar follows the configured zones, not the quota bars' fixed
      // thresholds, so it changes severity exactly when the gauge text does.
      text += renderUsageBar(pct, 4, theme, () => zone);
    }

    if (settings.segments.contextPercentage) {
      text += paint(`${pct}%`);
    }

    if (settings.segments.contextNumbers) {
      text += paint(` ${fmtTokens(tokens)}/${fmtTokens(max)}`);
    }

    return text;
  },

  tokens(input) {
    const { theme } = input;
    const inputTokens = Number.isFinite(input.totalInputTokens) ? Math.max(0, input.totalInputTokens) : 0;
    const outputTokens = Number.isFinite(input.totalOutputTokens) ? Math.max(0, input.totalOutputTokens) : 0;
    return theme.fg("dim", `↑${fmtTokens(inputTokens)} ↓${fmtTokens(outputTokens)}`);
  },

  tps(input) {
    const { isStreaming, currentTurnStartTime, currentTurnFirstTokenTime, currentTurnOutputTokens, lastTurnTps, theme } = input;
    if (isStreaming && currentTurnStartTime) {
      // Measure from the first token, not turn start, so live tok/s reflects
      // generation speed rather than TTFT/prefill/thinking latency. Falls back
      // to turn start when no tokens have streamed yet.
      const genStart = currentTurnFirstTokenTime ?? currentTurnStartTime;
      const elapsed = (Date.now() - genStart) / 1000;
      const liveTok = elapsed > 0 && Number.isFinite(currentTurnOutputTokens) && currentTurnOutputTokens > 0
        ? currentTurnOutputTokens / elapsed
        : 0;
      if (Number.isFinite(liveTok) && liveTok > 0) {
        return theme.fg("accent", `⚡${liveTok.toFixed(0)} tok/s`);
      }
      // Fall back to update-rate when no token data available
      const upd = elapsed > 0 && Number.isFinite(input.currentTurnUpdateCount)
        ? Math.max(0, input.currentTurnUpdateCount) / elapsed
        : 0;
      return theme.fg("accent", `⚡${(Number.isFinite(upd) ? upd : 0).toFixed(1)} upd/s`);
    } else if (Number.isFinite(lastTurnTps) && lastTurnTps > 0) {
      return theme.fg("dim", `⚡${lastTurnTps.toFixed(1)} tok/s`);
    }
    return "";
  },

  cost(input) {
    const { theme } = input;
    const cost = Number.isFinite(input.totalCost) ? Math.max(0, input.totalCost) : 0;
    return theme.fg("dim", `$${cost.toFixed(2)}`);
  },

  cache(input) {
    const { theme } = input;
    const cacheRead = Number.isFinite(input.totalCacheRead) ? Math.max(0, input.totalCacheRead) : 0;
    const inputTokens = Number.isFinite(input.totalInputTokens) ? Math.max(0, input.totalInputTokens) : 0;
    if (cacheRead <= 0) return "";
    // `input` excludes cache hits in pi-ai usage, so the prompt denominator is
    // uncached input plus cacheRead—not generated output tokens.
    const total = cacheRead + inputTokens;
    if (total <= 0) return "";
    const pct = Math.round((cacheRead / total) * 100);
    const color = pct >= 70 ? "success" : pct >= 40 ? "dim" : "warning";
    return theme.fg(color, `cache ${pct}%`);
  },

  turnCount(input) {
    const { turnNumber, theme } = input;
    if (!Number.isFinite(turnNumber) || turnNumber <= 0) return "";
    return theme.fg("dim", `#${turnNumber}`);
  },

  usageBars(input) {
    const { quotaUsage, theme, extraUsage } = input;
    const sep = " " + theme.fg("dim", "\u25b8") + " ";
    // The active provider comes first; extra providers from
    // PI_OBS_USAGE_PROVIDERS follow, so a Mistral allowance stays visible while
    // the session runs on Codex or Claude.
    const snapshots = [quotaUsage, ...(extraUsage ?? [])].filter(
      (snapshot): snapshot is NonNullable<typeof quotaUsage> => snapshot !== null && snapshot !== undefined,
    );
    const seen = new Set<string>();
    const rendered: string[] = [];
    for (const snapshot of snapshots) {
      const key = quotaProviderKey(snapshot.provider);
      if (seen.has(key)) continue;
      seen.add(key);
      const text = renderUsageBars(snapshot, theme);
      if (text) rendered.push(text);
    }
    return rendered.join(sep);
  },
};
