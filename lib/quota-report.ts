import { paceOf } from "@juanbenjumea/pi-provider-usage-fetcher";
import { quotaProviderKey, type QuotaSnapshot } from "./quota-provider.ts";

export function formatQuotaReport(
  active: QuotaSnapshot | null,
  extras: readonly QuotaSnapshot[],
  now = Date.now(),
): string {
  const sections: string[] = [];
  const seen = new Set<string>();
  for (const snapshot of [active, ...extras]) {
    if (!snapshot) continue;
    const id = quotaProviderKey(snapshot.provider);
    if (seen.has(id)) continue;
    seen.add(id);
    const sources = [snapshot.source, snapshot.includesHeaderWindows ? "response headers" : undefined].filter(Boolean);
    const title = `${snapshot.provider}${snapshot === active ? " (active)" : ""}${snapshot.plan ? ` · ${snapshot.plan}` : ""}`;
    const lines = [sources.length > 0 ? `${title} — ${sources.join(" + ")}` : title];
    if (snapshot.error) lines.push(`  Reading unavailable: ${snapshot.error}`);
    if (!snapshot.error && snapshot.windows.length === 0) lines.push("  No quota windows reported.");
    for (const window of snapshot.windows) {
      const reset = window.resetsAt ?? window.resetsIn ?? window.resetDescription;
      const percent = Number.isFinite(window.usedPercent)
        ? Math.round(Math.max(0, Math.min(100, window.usedPercent)))
        : 0;
      const pace = Number.isFinite(window.usedPercent) ? paceOf(window, now) : null;
      const paceText = pace && ({ spare: "ahead of budget", on_track: "on track", fast: "above pace" })[pace.kind];
      const eta = pace?.runsOutInMs;
      const runout = eta === undefined || !Number.isFinite(eta)
        ? ""
        : `; projected to run out in ${Math.max(1, Math.ceil(eta / 60_000))}m`;
      lines.push(`  ${window.label}: ${percent}% used${reset ? `; resets ${reset}` : ""}${paceText ? `; ${paceText}${runout}` : ""}`);
    }
    if (snapshot.credits?.unlimited) lines.push("  Credits: unlimited");
    else if (snapshot.credits?.balance !== undefined) lines.push(`  Credit balance: ${snapshot.credits.balance}`);
    if (snapshot.resetCredits) {
      const { available, nextExpiresAt } = snapshot.resetCredits;
      lines.push(`  Banked resets: ${available}${nextExpiresAt ? `; next expiry ${nextExpiresAt}` : ""}`);
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n") || "No subscription quota readings for the active or configured providers.";
}
