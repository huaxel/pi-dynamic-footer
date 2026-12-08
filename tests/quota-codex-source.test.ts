import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import registerObservability from "../observability.ts";
import { setQuotaCacheDir } from "../lib/quota-cache.ts";
import { resolveCodexSource, fetchQuota, setProviderAliasSource } from "../lib/quota-provider.ts";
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


test("/usage reports the active Codex plan and banked resets through the registered command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-usage-command-"));
  const env = {
    PI_CODING_AGENT_DIR: dir,
    PI_OBS_USAGE_SOURCE: "builtin",
    PI_OBS_USAGE_PROVIDERS: "none",
    PI_OBS_CODEX_SOURCE: "app-server",
    PI_CODEX_BIN: writeStubCodex(dir),
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, env);
    const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
    const host = { on() {}, registerCommand: commands.set.bind(commands) };
    registerObservability(host as unknown as ExtensionAPI);
    const usage = commands.get("usage");
    assert.ok(usage);
    const reports: string[] = [];
    await usage.handler("", {
      hasUI: true,
      model: { provider: "openai-codex" },
      ui: { notify: (message: string) => reports.push(message) },
    } as unknown as ExtensionCommandContext);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /Codex \(active\) · prolite — codex app-server/);
    assert.match(reports[0]!, /Banked resets: 2/);
  } finally {
    setQuotaCacheDir(null);
    setProviderAliasSource(undefined);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
