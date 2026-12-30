import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearProviderHeaderSamples,
  mergeProviderHeaderWindows,
  providerHeaderSample,
  recordProviderResponseHeaders,
} from "../lib/provider-headers.ts";
import { builtinRenderers } from "../lib/footer-engine/segments.js";
import type { QuotaSnapshot } from "@juanbenjumea/pi-provider-usage-fetcher";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const HOUR = 60 * 60_000;

function unifiedHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-5h-utilization": "0.26",
    "anthropic-ratelimit-unified-5h-reset": String(Math.round((NOW + 2 * HOUR) / 1000)),
    "anthropic-ratelimit-unified-7d-utilization": "0.54",
    "anthropic-ratelimit-unified-7d-reset": String(Math.round((NOW + 84 * HOUR) / 1000)),
    ...overrides,
  };
}

function polled(fetchedAt: number): QuotaSnapshot {
  return {
    provider: "Claude",
    fetchedAt,
    windows: [
      { label: "5h", usedPercent: 10, resetsIn: "2h" },
      { label: "Week", usedPercent: 40, resetsIn: "84h" },
    ],
  };
}

test("a response headers sample replaces matching polled windows when newer", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(200, unifiedHeaders(), NOW);
  const merged = mergeProviderHeaderWindows("claude", polled(NOW - HOUR))!;

  assert.equal(merged.windows.length, 2);
  assert.equal(merged.windows[0]!.usedPercent, 26);
  assert.equal(merged.windows[0]!.windowMinutes, 300);
  assert.equal(merged.windows[1]!.usedPercent, 54);
  // The polled snapshot answered a different question; its timestamp stays.
  assert.equal(merged.fetchedAt, NOW - HOUR);
});

test("an older sample never overwrites a fresher polled snapshot", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(200, unifiedHeaders(), NOW - HOUR);
  const snapshot = polled(NOW);
  assert.deepEqual(mergeProviderHeaderWindows("claude", snapshot), snapshot);
});

test("a sample for some windows keeps the rest of the snapshot", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(
    200,
    { "anthropic-ratelimit-unified-5h-utilization": "0.75" },
    NOW,
  );
  const merged = mergeProviderHeaderWindows("claude", polled(NOW - HOUR))!;
  assert.equal(merged.windows.length, 2);
  assert.equal(merged.windows[0]!.usedPercent, 75);
  assert.equal(merged.windows[1]!.usedPercent, 40); // untouched
});

test("a sample adds a window the polled snapshot lacked", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(200, unifiedHeaders(), NOW);
  const merged = mergeProviderHeaderWindows("claude", {
    provider: "Claude",
    fetchedAt: NOW - HOUR,
    windows: [{ label: "5h", usedPercent: 10 }],
  })!;
  assert.deepEqual(merged.windows.map((w) => w.label), ["5h", "Week"]);
});

test("API-key rate limit headers are not subscription quota", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(
    200,
    {
      "anthropic-ratelimit-requests-limit": "1000",
      "anthropic-ratelimit-requests-remaining": "999",
      "retry-after": "1",
    },
    NOW,
  );
  assert.equal(providerHeaderSample("claude"), undefined);
});

test("a rejected request still reports the window that rejected it", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(429, unifiedHeaders(), NOW);
  const sample = providerHeaderSample("claude");
  assert.equal(sample?.windows.length, 2);
  assert.equal(sample?.observedAt, NOW);
});

test("a newer header sample clears a previous fetch error", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(200, unifiedHeaders(), NOW);
  const merged = mergeProviderHeaderWindows("claude", {
    provider: "Claude",
    error: "HTTP 429",
    fetchedAt: NOW - HOUR,
    windows: [],
  })!;
  assert.equal(merged.error, undefined);
  assert.equal(merged.windows.length, 2);
});

test("a provider without header samples leaves its snapshot alone", () => {
  clearProviderHeaderSamples();
  recordProviderResponseHeaders(200, unifiedHeaders(), NOW);
  const codex = { provider: "Codex", fetchedAt: NOW - HOUR, windows: [{ label: "Week", usedPercent: 58 }] };
  assert.deepEqual(mergeProviderHeaderWindows("codex", codex), codex);
  assert.equal(mergeProviderHeaderWindows("codex", null), null);
});

test("usage bars mark a window that runs out before it resets", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  // The renderer paces against the wall clock, so the fixture must too:
  // 84h into a 168h week with 75% spent leaves ~28h at the observed rate.
  const now = Date.now();
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: {
      provider: "Claude",
      fetchedAt: now,
      windows: [
        {
          label: "Week",
          usedPercent: 75,
          kind: "weekly",
          windowMinutes: 7 * 24 * 60,
          resetsAt: new Date(now + 84 * HOUR).toISOString(),
          resetsIn: "84h",
        },
      ],
    },
  } as never);

  assert.match(rendered, /Week/);
  assert.match(rendered, /▼28h/);
});

test("usage bars stay unmarked for a window on or behind even use", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const now = Date.now();
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: {
      provider: "Claude",
      fetchedAt: now,
      windows: [
        {
          label: "Week",
          usedPercent: 50,
          kind: "weekly",
          windowMinutes: 7 * 24 * 60,
          resetsAt: new Date(now + 84 * HOUR).toISOString(),
        },
      ],
    },
  } as never);

  assert.doesNotMatch(rendered, /▼/);
});

test("fetchQuota lays newer header windows over a cached reading", async () => {
  clearProviderHeaderSamples();
  const { fetchQuota } = await import("../lib/quota-provider.ts");
  const polledAt = Date.now();
  const mockFetch: typeof fetch = async () =>
    Response.json({
      five_hour: { utilization: 10, resets_at: new Date(polledAt + 2 * HOUR).toISOString() },
      seven_day: { utilization: 40, resets_at: new Date(polledAt + 84 * HOUR).toISOString() },
    });

  // First reading: the polled source answers and is cached for the TTL.
  const polledSnapshot = await fetchQuota("claude", {
    apiKey: "claude-token",
    source: "builtin",
    force: true,
    fetchImpl: mockFetch,
  } as never);
  assert.equal(polledSnapshot?.windows[0]!.usedPercent, 10);

  // A later turn publishes fresher numbers on its response headers.
  recordProviderResponseHeaders(200, unifiedHeaders(), Date.now());

  // Within the TTL the cached reading is reused, then the newer headers win.
  const merged = await fetchQuota("claude", {
    apiKey: "claude-token",
    source: "builtin",
    fetchImpl: (async () => {
      throw new Error("the cached reading should answer");
    }) as unknown as typeof fetch,
  } as never);

  assert.equal(merged?.windows[0]!.usedPercent, 26);
  assert.equal(merged?.windows[1]!.usedPercent, 54);
  assert.equal(merged?.windows[0]!.windowMinutes, 300);
});
