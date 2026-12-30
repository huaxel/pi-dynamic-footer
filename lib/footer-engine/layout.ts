import { visibleWidth, truncateToWidth } from "@earendil-works/pi-tui";
import type { LayoutAssembler } from "./types.js";

/**
 * Display order and drop priority for the status line (line 1).
 * rank 0 = never dropped; higher rank = dropped later (more important).
 */
const STATUS_SPEC = [
  { key: "turnCount", rank: 1 },
  { key: "modelThink", rank: 0 },
  { key: "tps", rank: 2 },
  { key: "contextUsage", rank: 0 },
] as const;

/** Display order and drop priority for the accounting line (line 2). */
const ACCOUNTING_SPEC = [
  { key: "runtime", rank: 1 },
  { key: "pwd", rank: 2 },
  { key: "git", rank: 0 },
  { key: "tokens", rank: 3 },
  { key: "cache", rank: 4 },
  { key: "cost", rank: 0 },
  { key: "provider", rank: 0 },
] as const;

interface LinePart {
  key: string;
  text: string;
  width: number;
}

interface AssembledLine {
  text: string;
  width: number;
}

const WIDTH_CACHE_LIMIT = 512;
const widthCache = new Map<string, number>();

/**
 * Footer segments are mostly stable between ticks; cache their ANSI-aware
 * widths so repeated renders do not rescan the same styled strings.
 */
function cachedVisibleWidth(text: string): number {
  if (text.length > 512) return visibleWidth(text);
  const cached = widthCache.get(text);
  if (cached !== undefined) return cached;
  const width = visibleWidth(text);
  if (widthCache.size >= WIDTH_CACHE_LIMIT) widthCache.clear();
  widthCache.set(text, width);
  return width;
}

/**
 * Join a line's segments in display order, guaranteeing the result fits
 * `width`. When it overflows, the least important segments (rank > 0, lowest
 * rank first) are dropped instead of being cut mid-text; rank 0 segments are
 * always kept. As a last resort the model is shrunk so the context gauge stays
 * visible, otherwise the line is right-truncated.
 */
function assembleLine(
  segments: Record<string, string>,
  spec: ReadonlyArray<{ key: string; rank: number }>,
  sep: string,
  width: number,
): AssembledLine {
  if (!Number.isFinite(width) || width <= 0) return { text: "", width: 0 };
  const rankOf = (key: string) => spec.find((s) => s.key === key)?.rank ?? 0;
  const parts: LinePart[] = spec
    .filter((s) => typeof segments[s.key] === "string" && segments[s.key]!.length > 0)
    .map((s) => {
      const text = segments[s.key]!;
      return { key: s.key, text, width: cachedVisibleWidth(text) };
    });
  if (parts.length === 0) return { text: "", width: 0 };
  const sepWidth = cachedVisibleWidth(sep);
  const join = (list: LinePart[]) => list.map((p) => p.text).join(sep);
  const widthOf = (list: LinePart[]) =>
    list.reduce((sum, part) => sum + part.width, 0) + sepWidth * Math.max(0, list.length - 1);

  let selected = parts.slice();
  let lineWidth = widthOf(selected);
  while (lineWidth > width) {
    let dropIdx = -1;
    let lowest = Number.POSITIVE_INFINITY;
    selected.forEach((p, i) => {
      const rank = rankOf(p.key);
      if (rank > 0 && rank < lowest) {
        lowest = rank;
        dropIdx = i;
      }
    });
    if (dropIdx < 0) break;
    selected.splice(dropIdx, 1);
    lineWidth = widthOf(selected);
  }

  const line = join(selected);
  if (lineWidth <= width) return { text: line, width: lineWidth };

  // Last resort: keep the context gauge visible by shrinking the model.
  const model = selected.find((p) => p.key === "modelThink");
  const gauge = selected.find((p) => p.key === "contextUsage");
  if (model && gauge) {
    const budget = width - gauge.width - sepWidth;
    if (budget > 0) {
      const text = truncateToWidth(model.text, budget) + sep + gauge.text;
      return { text, width: cachedVisibleWidth(text) };
    }
  }
  const text = truncateToWidth(line, width);
  return { text, width: cachedVisibleWidth(text) };
}

export const defaultAssembler: LayoutAssembler = (segments, width, theme) => {
  if (!Number.isFinite(width) || width <= 0) return [];
  const sep = " " + theme.fg("dim", "▸") + " ";

  function padLine(line: AssembledLine): string {
    if (line.width < width) return line.text + " ".repeat(width - line.width);
    return line.text;
  }

  // Line 1 — current generation state (context gauge + model always survive)
  const line1 = assembleLine(segments, STATUS_SPEC, sep, width);
  // Line 2 — session / accounting (git, cost + provider always survive)
  const line2 = assembleLine(segments, ACCOUNTING_SPEC, sep, width);
  // Line 3 — quota bars only (separate line so it doesn't crowd accounting)
  const line3 = segments["usageBars"] || "";
  const line3Width = cachedVisibleWidth(line3);

  const lines = [line1, line2]
    // Filter before padding: an empty segment list would otherwise be padded
    // into a full-width blank line that survives the check below.
    .filter((line) => line.width > 0)
    .map(padLine);
  if (line3Width === 0) return lines;
  return [...lines, line3Width > width ? truncateToWidth(line3, width) : line3];
};
