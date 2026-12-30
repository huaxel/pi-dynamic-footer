/**
 * Quota observed on provider response headers.
 *
 * Pi fires `after_provider_response` with the status and headers of every
 * provider HTTP response. Providers that publish subscription quota there (the
 * biggest one being Anthropic's `anthropic-ratelimit-unified-*` family on
 * claude.ai logins) answer the question "how much is left" at no extra cost and
 * with no polling endpoint to be throttled by.
 *
 * The windows are kept per provider and merged into the polled snapshot only
 * when they are newer than it, so a stale header never overwrites a fresh
 * reading and vice versa.
 */

import {
  parseClaudeRateLimitHeaders,
  type QuotaSnapshot,
  type QuotaWindow,
} from "@juanbenjumea/pi-provider-usage-fetcher";

export interface ProviderHeaderSample {
  windows: QuotaWindow[];
  /** When the provider response carrying these windows was observed. */
  observedAt: number;
}

const samples = new Map<string, ProviderHeaderSample>();

/**
 * Record the quota windows a provider advertised on its own response headers.
 *
 * Response headers are provider-specific, so parsing stays here rather than in
 * a generic loop: today only Claude publishes subscription windows this way.
 */
export function recordProviderResponseHeaders(
  status: number,
  headers: Record<string, string> | undefined,
  now: number = Date.now(),
): void {
  if (!headers || typeof headers !== "object" || !Number.isFinite(now)) return;
  // The windows ride both 200s and 429s: a rejected request reports the window
  // that rejected it, which is exactly when the number matters most.
  void status;
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") normalized[name] = value;
  }
  const windows = parseClaudeRateLimitHeaders(normalized);
  if (windows.length === 0) return;
  samples.set("claude", { windows, observedAt: now });
}

/** The last windows observed for a provider, if any. */
export function providerHeaderSample(provider: string): ProviderHeaderSample | undefined {
  return samples.get(provider);
}

/** Test support: forget every sample. */
export function clearProviderHeaderSamples(): void {
  samples.clear();
}

/**
 * Replace a snapshot's windows with the header-observed ones for the labels the
 * headers cover, when the headers are newer than the snapshot.
 *
 * Labels are the join key because both sources derive them from the same
 * provider semantics (`5h`, `Week`). A header sample that reports only one of
 * two windows keeps the other from the snapshot rather than dropping it.
 */
export function mergeProviderHeaderWindows(
  provider: string,
  snapshot: QuotaSnapshot | null,
): QuotaSnapshot | null {
  if (!snapshot) return snapshot;
  const sample = samples.get(provider);
  // Only a strictly older sample defers to the snapshot: on a tie the response
  // header is the newer observation of the two.
  if (!sample || sample.windows.length === 0 || sample.observedAt < snapshot.fetchedAt) return snapshot;

  const fresh = new Map(sample.windows.map((window) => [window.label, window]));
  const replaced = new Set<string>();
  const windows = snapshot.windows.map((window) => {
    const observed = fresh.get(window.label);
    if (!observed) return window;
    replaced.add(window.label);
    return observed;
  });
  for (const [label, window] of fresh) {
    if (!replaced.has(label)) windows.push(window);
  }
  // A valid header observation supersedes the previous fetch failure; keeping
  // the old error makes `/usage` report unavailable alongside real windows and
  // causes automatic extras to be filtered out.
  const { error: _error, ...rest } = snapshot;
  return { ...rest, windows };
}
