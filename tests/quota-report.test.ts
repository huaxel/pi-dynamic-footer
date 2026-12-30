import assert from "node:assert/strict";
import { test } from "node:test";
import { formatQuotaReport } from "../lib/quota-report.ts";

test("quota report keeps the active provider first, including its zero windows and extra metadata", () => {
  const now = Date.parse("2026-01-01T04:00:00Z");
  const report = formatQuotaReport({
    provider: "Codex", source: "codex app-server", plan: "pro", fetchedAt: now,
    credits: { balance: "0" }, resetCredits: { available: 2, nextExpiresAt: "2026-01-05T00:00:00Z" },
    windows: [
      { label: "Week", usedPercent: 0 },
      { label: "5h", usedPercent: 90, windowMinutes: 300, resetsAt: "2026-01-01T07:00:00Z" },
    ],
  }, [
    { provider: "codex", windows: [], fetchedAt: now },
    { provider: "Claude", source: "builtin", includesHeaderWindows: true, windows: [], error: "HTTP 429", fetchedAt: now },
  ], now);
  assert.match(report, /^Codex \(active\) · pro — codex app-server/);
  assert.match(report, /Week: 0% used/);
  assert.match(report, /5h: 90% used; resets 2026-01-01T07:00:00Z; above pace; projected to run out in 14m/);
  assert.match(report, /Credit balance: 0\n  Banked resets: 2; next expiry 2026-01-05T00:00:00Z/);
  assert.match(report, /Claude — builtin \+ response headers\n  Reading unavailable: HTTP 429/);
  assert.doesNotMatch(report, /^codex$/m);
});

test("quota report distinguishes no providers from a provider reporting no windows", () => {
  assert.match(formatQuotaReport(null, []), /^No subscription quota readings/);
  assert.match(formatQuotaReport(null, [{ provider: "Codex", windows: [], fetchedAt: 0 }]), /No quota windows reported/);
});

test("quota report deduplicates provider display labels by canonical identity", () => {
  const report = formatQuotaReport(
    {
      provider: "opencode-go (Main)",
      windows: [{ label: "5h", usedPercent: 10 }],
      fetchedAt: 1,
    },
    [
      {
        provider: "opencode-go (Backup)",
        windows: [{ label: "5h", usedPercent: 90 }],
        fetchedAt: 1,
      },
    ],
  );
  assert.match(report, /Main/);
  assert.doesNotMatch(report, /Backup/);
});
