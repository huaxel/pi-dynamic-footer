import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolveCodexSource, fetchQuota } from "../lib/quota-provider.ts";
import { builtinRenderers } from "../lib/footer-engine/segments.js";

const RATE_LIMITS = {
  rateLimits: {
    primary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1796890897 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    planType: "prolite",
  },
  rateLimitResetCredits: { availableCount: 2, credits: [{ status: "available", expiresAt: 1797114918 }] },
};

const STUB_SCRIPT = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
  if (message.method === "initialize") return reply({});
  if (message.method === "account/rateLimits/read") return reply(${JSON.stringify(RATE_LIMITS)});
  reply({});
});
`;

function writeStubCodex(dir: string): string {
  const path = join(dir, "codex");
  writeFileSync(path, `#!${process.execPath}\n${STUB_SCRIPT}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("resolveCodexSource opts in only for the app-server value", () => {
  assert.equal(resolveCodexSource("app-server"), "app-server");
  assert.equal(resolveCodexSource(" App-Server "), "app-server");
  assert.equal(resolveCodexSource("http"), "http");
  assert.equal(resolveCodexSource("codexbar"), "http");
  assert.equal(resolveCodexSource(undefined), "http");
  assert.equal(resolveCodexSource(""), "http");
});

test("fetchQuota reads Codex from the local CLI when the source says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-codex-"));
  try {
    const binary = writeStubCodex(dir);
    const snapshot = await fetchQuota("codex", {
      source: "builtin",
      force: true,
      codexSource: "app-server",
      codexBinary: binary,
    } as never);

    assert.equal(snapshot?.error, undefined);
    // The plan's only window is a week; a positional label would say "5h".
    assert.equal(snapshot?.windows[0]!.label, "Week");
    assert.equal(snapshot?.windows[0]!.usedPercent, 61);
    assert.equal(snapshot?.resetCredits?.available, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bars show banked resets next to the windows", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: {
      provider: "Codex",
      fetchedAt: Date.now(),
      windows: [{ label: "Week", usedPercent: 61, resetsIn: "2d8h" }],
      resetCredits: { available: 2, nextExpiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString() },
    },
  } as never);
  assert.match(rendered, /^codex Week/);
  assert.match(rendered, /⟲2/);
});

test("no banked reset mark without banked resets", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const render = (resetCredits?: { available: number }) =>
    builtinRenderers.usageBars!({
      theme,
      quotaUsage: {
        provider: "Codex",
        fetchedAt: Date.now(),
        windows: [{ label: "Week", usedPercent: 61, resetsIn: "2d8h" }],
        ...(resetCredits ? { resetCredits } : {}),
      },
    } as never);

  assert.doesNotMatch(render(), /⟲/);
  assert.doesNotMatch(render({ available: 0 }), /⟲/);
});
