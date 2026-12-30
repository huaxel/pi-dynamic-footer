import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerObservability from "../observability.ts";
import { setQuotaCacheDir } from "../lib/quota-cache.ts";
import { setProviderAliasSource } from "../lib/quota-provider.ts";
import { clearProviderHeaderSamples } from "../lib/provider-headers.ts";

const HOUR = 60 * 60_000;

function unifiedHeaders(usedPercent: number, now: number): Record<string, string> {
  const utilization = String(usedPercent / 100);
  const reset = String(Math.floor((now + 2 * HOUR) / 1000));
  return {
    "anthropic-ratelimit-unified-5h-utilization": utilization,
    "anthropic-ratelimit-unified-5h-reset": reset,
    "anthropic-ratelimit-unified-7d-utilization": utilization,
    "anthropic-ratelimit-unified-7d-reset": String(Math.floor((now + 84 * HOUR) / 1000)),
  };
}

test("response headers update the active Claude footer immediately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-headers-live-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { access: "test-token" } }));
  const env = {
    PI_CODING_AGENT_DIR: dir,
    PI_OBS_USAGE_SOURCE: "builtin",
    PI_OBS_USAGE_PROVIDERS: "none",
  };
  const previousEnv = Object.entries(env).map(([key, value]) => [key, process.env[key]] as const);
  const originalFetch = globalThis.fetch;
  try {
    Object.assign(process.env, env);
    clearProviderHeaderSamples();

    globalThis.fetch = (async () =>
      Response.json({
        five_hour: { utilization: 10, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() },
        seven_day: { utilization: 40, resets_at: new Date(Date.now() + 84 * HOUR).toISOString() },
      })) as typeof fetch;

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const host = {
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, handler);
      },
      registerCommand() {},
      getThinkingLevel: () => "medium",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      setModel: async () => true,
    };
    registerObservability(host as unknown as ExtensionAPI);

    let footerFactory: ((tui: unknown, theme: unknown, footerData: unknown) => {
      render(width: number): string[];
      dispose(): void;
    }) | undefined;
    const ctx = {
      cwd: dir,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      getContextUsage: () => null,
      ui: {
        notify: () => {},
        setFooter: (factory: typeof footerFactory) => {
          footerFactory = factory;
        },
      },
    };

    await handlers.get("session_start")!({}, ctx);
    assert.ok(footerFactory);
    let renders = 0;
    const footer = footerFactory(
      { requestRender: () => { renders++; } },
      { fg: (_color: string, text: string) => text },
      {
        onBranchChange: () => () => {},
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
      },
    );

    // Baseline is the polled reading, not the response headers.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(footer.render(160).join("\n"), /10%/);

    const now = Date.now();
    await handlers.get("after_provider_response")!(
      { status: 200, headers: unifiedHeaders(73, now) },
      ctx,
    );
    assert.ok(renders >= 1, "a newer header sample triggers a footer render");
    const afterFirst = footer.render(160).join("\n");
    assert.match(afterFirst, /73%/);

    const rendersAfterFirst = renders;
    await handlers.get("after_provider_response")!(
      { status: 429, headers: unifiedHeaders(81, now + 1) },
      ctx,
    );
    assert.ok(renders > rendersAfterFirst, "a 429 header sample also updates the footer");
    assert.match(footer.render(160).join("\n"), /81%/);
    footer.dispose();
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderHeaderSamples();
    setQuotaCacheDir(null);
    setProviderAliasSource(undefined);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
