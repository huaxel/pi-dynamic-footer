import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerObservability from "../observability.ts";
import { setQuotaCacheDir } from "../lib/quota-cache.ts";
import { setProviderAliasSource } from "../lib/quota-provider.ts";
import { clearProviderHeaderSamples } from "../lib/provider-headers.ts";

const HOUR = 60 * 60_000;

async function withEnv<T>(env: Record<string, string>, run: () => T | Promise<T>): Promise<T> {
  const previous = Object.entries(env).map(([key, value]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function registerHost(setModel: () => Promise<boolean> = async () => true) {
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const host = {
    on() {},
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) {
      commands.set(name, command);
    },
    getThinkingLevel: () => "medium",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    setModel,
  };
  registerObservability(host as unknown as ExtensionAPI);
  return commands;
}

test("/footer toggle persists visibility and restores the default footer when disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-toggle-"));
  try {
    await withEnv({ PI_CODING_AGENT_DIR: dir }, async () => {
      const notices: string[] = [];
      const footers: unknown[] = [];
      const commands = registerHost();
      const footer = commands.get("footer")!;
      const ctx = {
        mode: "tui",
        ui: {
          notify: (message: string) => notices.push(message),
          setFooter: (value: unknown) => footers.push(value),
        },
      };
      await footer.handler("toggle", ctx as never);
      assert.equal(footers.at(-1), undefined);
      assert.match(notices.at(-1) ?? "", /disabled \(default footer restored\)/);
      const saved = JSON.parse(readFileSync(join(dir, "observability", "settings.json"), "utf8"));
      assert.equal(saved.footerEnabled, false);

      await footer.handler("toggle", ctx as never);
      assert.equal(typeof footers.at(-1), "function");
      assert.match(notices.at(-1) ?? "", /Observability footer enabled/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/footer path persists the display mode and reports an env pin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-path-"));
  try {
    await withEnv({ PI_CODING_AGENT_DIR: dir }, async () => {
      const notices: string[] = [];
      const footer = registerHost().get("footer")!;
      const ctx = {
        mode: "tui",
        ui: { notify: (message: string) => notices.push(message) },
      };
      await footer.handler("path", ctx as never);
      assert.match(notices.at(-1) ?? "", /Footer path: full path/);
      let saved = JSON.parse(readFileSync(join(dir, "observability", "settings.json"), "utf8"));
      assert.equal(saved.showFullPath, true);

      await footer.handler("path", ctx as never);
      assert.match(notices.at(-1) ?? "", /Footer path: folder name/);
      saved = JSON.parse(readFileSync(join(dir, "observability", "settings.json"), "utf8"));
      assert.equal(saved.showFullPath, false);
    });

    await withEnv({ PI_CODING_AGENT_DIR: dir, PI_OBS_SHOW_FULL_PATH: "1" }, async () => {
      const notices: string[] = [];
      const footer = registerHost().get("footer")!;
      const ctx = {
        mode: "tui",
        ui: { notify: (message: string) => notices.push(message) },
      };
      await footer.handler("path", ctx as never);
      assert.match(notices.at(-1) ?? "", /PI_OBS_SHOW_FULL_PATH pins full paths for this session/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/footer toggle and path explain that interactive mode is required", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-non-tui-"));
  try {
    await withEnv({ PI_CODING_AGENT_DIR: dir }, async () => {
      const notices: string[] = [];
      const commands = registerHost();
      const footer = commands.get("footer")!;
      const ctx = {
        mode: "print",
        ui: { notify: (message: string) => notices.push(message) },
      };
      await footer.handler("toggle", ctx as never);
      await footer.handler("path", ctx as never);
      assert.match(notices[0] ?? "", /Footer toggle requires interactive mode/);
      assert.match(notices[1] ?? "", /Footer path toggle requires interactive mode/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/footer advertises switch and treats a windowless provider as unmetered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-switch-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { access: "test-token" } }));
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    await withEnv(
      { PI_CODING_AGENT_DIR: dir, PI_OBS_USAGE_SOURCE: "builtin", PI_OBS_USAGE_PROVIDERS: "none" },
      async () => {
        const notices: string[] = [];
        let setModelCalls = 0;
        const commands = registerHost(async () => { setModelCalls++; return true; });
        const footer = commands.get("footer")!;
        assert.match(footer.description ?? "", /switch/);
        const completions = await footer.getArgumentCompletions?.("sw");
        assert.ok(Array.isArray(completions) && completions.some((item) => item.value === "switch"));

        const ctx = {
          modelRegistry: {
            getAvailable: () => [{ provider: "claude", id: "claude-sonnet-4-5", cost: { input: 1, output: 1 } }],
            find: () => ({ provider: "claude", id: "claude-sonnet-4-5" }),
          },
          ui: { notify: (message: string) => notices.push(message) },
        };
        await footer.handler("switch sonnet", ctx as never);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.match(notices.at(-1) ?? "", /No candidate has a quota reading/);
        assert.match(notices.at(-1) ?? "", /No meter: claude/);
        assert.equal(setModelCalls, 0);
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderHeaderSamples();
    setQuotaCacheDir(null);
    setProviderAliasSource(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/usage passes a registry API key to configured extra providers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-extra-key-"));
  const originalFetch = globalThis.fetch;
  let authorization: string | null = null;
  const now = Date.now();
  try {
    globalThis.fetch = (async (_input, init) => {
      authorization = new Headers(init?.headers).get("authorization");
      return Response.json({
        usage: { windowQuotaUsed: 200, weekQuotaUsed: 6500, windowRequests: 100, weekRequests: 3000 },
        plan: { name: "Pro", requestsPerWindow: 800, requestsPerWeek: 13000, windowHours: 5 },
        limits: {
          windowQuotaUsed: 200,
          weekQuotaUsed: 6500,
          windowResetAt: now + 3_600_000,
          weeklyResetAt: now + 86_400_000,
        },
      });
    }) as typeof fetch;
    await withEnv(
      { PI_CODING_AGENT_DIR: dir, PI_OBS_USAGE_SOURCE: "builtin", PI_OBS_USAGE_PROVIDERS: "openference" },
      async () => {
        const commands = registerHost();
        const reports: string[] = [];
        const ctx = {
          hasUI: true,
          model: undefined,
          modelRegistry: {
            getApiKeyForProvider: async (provider: string) =>
              provider === "openference" ? "sk-registry" : undefined,
          },
          ui: { notify: (message: string) => reports.push(message) },
        };
        await commands.get("usage")!.handler("", ctx as never);
        assert.equal(authorization, "Bearer sk-registry");
        assert.match(reports.at(-1) ?? "", /Openference[^\n]*\n[\s\S]*25% used/);
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderHeaderSamples();
    setQuotaCacheDir(null);
    setProviderAliasSource(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/usage surfaces a permanent extra-provider failure instead of stale quota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "footer-extras-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { access: "test-token" } }));
  const originalFetch = globalThis.fetch;
  let fail = false;
  try {
    globalThis.fetch = (async () =>
      fail
        ? new Response("Unauthorized", { status: 401 })
        : Response.json({
            five_hour: { utilization: 35, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() },
          })) as typeof fetch;
    await withEnv(
      {
        PI_CODING_AGENT_DIR: dir,
        PI_OBS_USAGE_SOURCE: "builtin",
        PI_OBS_USAGE_PROVIDERS: "claude",
      },
      async () => {
        const commands = registerHost();
        const usage = commands.get("usage")!;
        const reports: string[] = [];
        const ctx = {
          hasUI: true,
          model: { provider: "unmetered-provider" },
          ui: { notify: (message: string) => reports.push(message) },
        };
        await usage.handler("", ctx as never);
        assert.match(reports.at(-1) ?? "", /Claude[^\n]*\n[\s\S]*35% used/);

        fail = true;
        await usage.handler("", ctx as never);
        const after = reports.at(-1) ?? "";
        assert.match(after, /Reading unavailable: auth-expired/);
        assert.match(after, /Claude/);
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderHeaderSamples();
    setQuotaCacheDir(null);
    setProviderAliasSource(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
