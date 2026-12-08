import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  codexbarBinary,
  codexbarConfigPath,
  codexbarProviderId,
  codexbarWindows,
  fetchCodexbarUsage,
  parseCodexbarOutput,
  piProviderFromCodexbar,
  readCodexbarEnabledProviders,
  resetCodexbarState,
} from "../lib/codexbar-quota.ts";
import {
  autoUsageProviders,
  fetchQuota,
  resolveExtraUsageProviders,
  resolveUsageSource,
} from "../lib/quota-provider.ts";

/* ───── Fixtures ───── */

const CLAUDE_PAYLOAD = JSON.stringify([
  {
    provider: "claude",
    rateWindowLabels: { primary: "Session", secondary: "Weekly" },
    usage: {
      primary: {
        usedPercent: 9,
        windowMinutes: 300,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        resetDescription: "in an hour",
      },
      secondary: {
        usedPercent: 8,
        windowMinutes: 10080,
        resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
        resetDescription: "tomorrow",
      },
      tertiary: null,
    },
  },
]);

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-footer-codexbar."));
}

/** A stand-in binary: records its argv and prints a canned payload. */
function writeFakeBinary(dir: string, options: {
  stdout: string;
  exitCode?: number;
  sleepSeconds?: number;
}): { bin: string; argvFile: string; runsFile: string } {
  const bin = join(dir, "codexbar");
  const argvFile = join(dir, "argv");
  const runsFile = join(dir, "runs");
  const body = options.sleepSeconds
    ? `sleep ${options.sleepSeconds}\n`
    : [
        `printf '%s\\n' "$*" >> '${argvFile}'`,
        `echo run >> '${runsFile}'`,
        `cat <<'PAYLOAD'`,
        options.stdout,
        `PAYLOAD`,
        `exit ${options.exitCode ?? 0}`,
      ].join("\n");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return { bin, argvFile, runsFile };
}

/** Run with a codexbar config that enables the given ids (empty = none). */
async function withCodexbarConfig<T>(dir: string, ids: string[], run: () => Promise<T>): Promise<T> {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ version: 1, providers: ids.map((id) => ({ id, enabled: true })) }));
  const previous = process.env.CODEXBAR_CONFIG;
  process.env.CODEXBAR_CONFIG = path;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CODEXBAR_CONFIG;
    else process.env.CODEXBAR_CONFIG = previous;
  }
}

function withBinary<T>(bin: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.PI_OBS_CODEXBAR_BIN;
  process.env.PI_OBS_CODEXBAR_BIN = bin;
  resetCodexbarState();
  return run().finally(() => {
    if (previous === undefined) delete process.env.PI_OBS_CODEXBAR_BIN;
    else process.env.PI_OBS_CODEXBAR_BIN = previous;
    resetCodexbarState();
  });
}

test("Claude Code uses enabled CodexBar Claude before Pi's Anthropic credentials", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: CLAUDE_PAYLOAD });
    let builtinCalls = 0;
    await withCodexbarConfig(dir, ["claude"], () =>
      withBinary(fake.bin, async () => {
        const snapshot = await fetchQuota("claude-code", {
          source: "auto",
          apiKey: "pi-anthropic-test-token",
          fetchImpl: async () => {
            builtinCalls++;
            return Response.json({ five_hour: { utilization: 0.4 } });
          },
        });
        assert.equal(snapshot?.windows[0]?.usedPercent, 9);
        assert.equal(builtinCalls, 0);
        assert.equal(readFileSync(fake.argvFile, "utf8").trim(), "usage --provider claude --format json --no-color");
      }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude Code does not get a duplicate Claude quota bar in auto discovery", () => {
  assert.deepEqual(resolveExtraUsageProviders("auto", "claude-code", ["claude", "codex"]), ["codex"]);
});

/* ───── Provider mapping ───── */

test("pi provider ids map to codexbar ids where the names differ", () => {
  assert.equal(codexbarProviderId("openai-codex"), "codex");
  assert.equal(codexbarProviderId("codex"), "codex");
  assert.equal(codexbarProviderId("opencode-go"), "opencodego");
  assert.equal(codexbarProviderId("github-copilot"), "copilot");
  assert.equal(codexbarProviderId("kimi-coding"), "kimi");
  assert.equal(codexbarProviderId("cline-pass"), "clinepass");
  assert.equal(codexbarProviderId("google-gemini-cli"), "gemini");
  assert.equal(codexbarProviderId("vercel-ai-gateway"), "vercel");
  assert.equal(codexbarProviderId("amazon-bedrock"), "bedrock");
  assert.equal(codexbarProviderId("moonshotai-cn"), "moonshot");
  assert.equal(codexbarProviderId("zai-coding-cn"), "zai");
  // Providers CodexBar cannot serve, or that the shared fetcher owns.
  assert.equal(codexbarProviderId("openrouter"), "openrouter");
  assert.equal(codexbarProviderId("deepseek"), "deepseek");
  assert.equal(codexbarProviderId("not-a-provider"), null);
  assert.equal(codexbarProviderId(""), null);
});

test("codexbar ids map back to the footer's provider keys", () => {
  assert.equal(piProviderFromCodexbar("opencodego"), "opencode-go");
  assert.equal(piProviderFromCodexbar("clinepass"), "cline-pass");
  assert.equal(piProviderFromCodexbar("codex"), "codex");
  assert.equal(piProviderFromCodexbar("antigravity"), "antigravity");
  assert.equal(piProviderFromCodexbar(" OpenRouter "), "openrouter");
});

/* ───── Config discovery ───── */

test("codexbar config path follows the CLI's own precedence", () => {
  const home = "/home/someone";
  assert.equal(
    codexbarConfigPath({ CODEXBAR_CONFIG: "/custom/config.json" }, home),
    "/custom/config.json",
  );
  assert.equal(
    codexbarConfigPath({ XDG_CONFIG_HOME: "/xdg" }, home),
    "/xdg/codexbar/config.json",
  );
  // No override and no XDG default on disk: the legacy location wins last.
  assert.equal(codexbarConfigPath({}, home), join(home, ".codexbar", "config.json"));
});

test("enabled codexbar providers become footer keys, disabled ones are skipped", () => {
  const dir = makeTempDir();
  try {
    const config = {
      version: 1,
      providers: [
        { id: "opencodego", enabled: true },
        { id: "claude" },
        { id: "openai", enabled: false },
        { id: "antigravity", enabled: true },
        { id: "" },
        { nope: true },
        "garbage",
      ],
    };
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(config));
    assert.deepEqual(readCodexbarEnabledProviders({ env: { CODEXBAR_CONFIG: path }, home: dir }), [
      "opencode-go",
      "claude",
      "antigravity",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing or malformed codexbar config adds nothing", () => {
  const dir = makeTempDir();
  try {
    assert.deepEqual(readCodexbarEnabledProviders({ env: {}, home: dir }), []);
    const path = join(dir, "broken.json");
    writeFileSync(path, "{not json");
    assert.deepEqual(readCodexbarEnabledProviders({ env: { CODEXBAR_CONFIG: path }, home: dir }), []);
    writeFileSync(path, JSON.stringify({ providers: "nope" }));
    assert.deepEqual(readCodexbarEnabledProviders({ env: { CODEXBAR_CONFIG: path }, home: dir }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ───── Payload mapping ───── */

test("codexbar windows keep CodexBar's own labels and resets", () => {
  const snapshot = parseCodexbarOutput("claude", CLAUDE_PAYLOAD);
  assert.equal(snapshot.provider, "claude");
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.windows.length, 2);
  assert.deepEqual(
    snapshot.windows.map((window) => [window.label, window.usedPercent, window.slot]),
    [["Session", 9, "primary"], ["Weekly", 8, "secondary"]],
  );
  assert.match(snapshot.windows[0]!.resetsIn ?? "", /^\d+[hm]/);
});

test("a window without a CodexBar label derives one from its duration", () => {
  const windows = codexbarWindows({
    secondary: { usedPercent: 31, windowMinutes: 10080 },
    primary: { usedPercent: 12, windowMinutes: 300 },
    tertiary: { usedPercent: 4, windowMinutes: 90 },
  });
  assert.deepEqual(windows.map((window) => window.label), ["5h", "Week", "1.5h"]);
  assert.equal(windows[0]!.resetsIn, undefined);
});

test("entries without a numeric percentage are skipped, not zeroed", () => {
  assert.deepEqual(codexbarWindows({ primary: { usedPercent: "9" }, secondary: null }), []);
  assert.deepEqual(codexbarWindows(null), []);
  // A percentage out of range is still clamped, not dropped.
  assert.equal(codexbarWindows({ primary: { usedPercent: 140 } })[0]!.usedPercent, 100);
});

test("credit-only providers render a used/total bar", () => {
  const windows = codexbarWindows({
    details: [
      {
        title: "Credits",
        rows: [
          { label: "Remaining", value: "$0.33" },
          { label: "Used", value: "$19.67" },
          { label: "Total added", value: "$20.00" },
        ],
      },
    ],
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.label, "Credits");
  assert.equal(Math.round(windows[0]!.usedPercent), 98);
});

test("unparseable credit rows invent no percentage", () => {
  const windows = codexbarWindows({
    details: [{ title: "Credits", rows: [{ label: "Remaining", value: "plenty" }] }],
  });
  assert.deepEqual(windows, []);
});

test("a codexbar provider failure becomes a visible snapshot error", () => {
  const payload = JSON.stringify([
    { provider: "zed", error: { kind: "provider", code: 1, message: "Zed editor login requires macOS." } },
  ]);
  const snapshot = parseCodexbarOutput("zed", payload);
  assert.equal(snapshot.provider, "zed");
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "Zed editor login requires macOS.");
});

test("garbage output is an error, not an empty allowance", () => {
  assert.equal(parseCodexbarOutput("claude", "<html>boom</html>").error, "invalid codexbar output");
  assert.equal(parseCodexbarOutput("claude", "[{}]").windows.length, 0);
});

/* ───── Spawning ───── */

test("fetchCodexbarUsage spawns the CLI with the mapped id and caches the reading", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: CLAUDE_PAYLOAD });
    await withBinary(fake.bin, async () => {
      const snapshot = await fetchCodexbarUsage("anthropic");
      assert.ok(snapshot);
      assert.equal(snapshot!.provider, "claude");
      assert.equal(snapshot!.windows.length, 2);

      // A second call inside the TTL must not spawn again.
      await fetchCodexbarUsage("anthropic");
      assert.equal(readFileSync(fake.runsFile, "utf8").trim().split("\n").length, 1);

      // `force` is the periodic refresh: it reads fresh numbers.
      await fetchCodexbarUsage("anthropic", { force: true });
      assert.equal(readFileSync(fake.runsFile, "utf8").trim().split("\n").length, 2);

      const argv = readFileSync(fake.argvFile, "utf8").trim().split("\n");
      assert.equal(argv[0], "usage --provider claude --format json --no-color");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown provider id never spawns codexbar", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: CLAUDE_PAYLOAD });
    await withBinary(fake.bin, async () => {
      assert.equal(await fetchCodexbarUsage("openruter"), null);
      assert.throws(() => readFileSync(fake.runsFile, "utf8"), /ENOENT/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failure is reported and not cached", async () => {
  const dir = makeTempDir();
  try {
    const payload = JSON.stringify([{ provider: "mistral", error: { message: "requires web support" } }]);
    const fake = writeFakeBinary(dir, { stdout: payload, exitCode: 1 });
    await withBinary(fake.bin, async () => {
      const first = await fetchCodexbarUsage("mistral");
      assert.equal(first!.error, "requires web support");
      const second = await fetchCodexbarUsage("mistral");
      assert.equal(second!.error, "requires web support");
      assert.equal(readFileSync(fake.runsFile, "utf8").trim().split("\n").length, 2);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hung codexbar is killed at the timeout", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: "", sleepSeconds: 5 });
    await withBinary(fake.bin, async () => {
      const snapshot = await fetchCodexbarUsage("claude", { timeoutMs: 150 });
      assert.match(snapshot!.error ?? "", /timed out after/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing binary is reported as unavailable instead of spawning", () => {
  const previous = process.env.PI_OBS_CODEXBAR_BIN;
  process.env.PI_OBS_CODEXBAR_BIN = "/nonexistent/codexbar";
  resetCodexbarState();
  try {
    assert.equal(codexbarBinary(), null);
  } finally {
    if (previous === undefined) delete process.env.PI_OBS_CODEXBAR_BIN;
    else process.env.PI_OBS_CODEXBAR_BIN = previous;
    resetCodexbarState();
  }
});

/* ───── Source routing ───── */

test("PI_OBS_USAGE_SOURCE parsing keeps the safe default", () => {
  assert.equal(resolveUsageSource(undefined), "auto");
  assert.equal(resolveUsageSource(""), "auto");
  assert.equal(resolveUsageSource("AUTO"), "auto");
  assert.equal(resolveUsageSource(" builtin "), "builtin");
  assert.equal(resolveUsageSource("codexbar"), "codexbar");
  assert.equal(resolveUsageSource("codebar"), "auto");
});

test("builtin mode keeps unknown providers unknown", async () => {
  assert.equal(await fetchQuota("openrouter", { source: "builtin" }), null);
});

const OPENROUTER_PAYLOAD = JSON.stringify([
  {
    provider: "openrouter",
    usage: {
      details: [{
        title: "Credits",
        rows: [
          { label: "Used", value: "$5.00" },
          { label: "Total", value: "$10.00" },
        ],
      }],
    },
  },
]);

test("auto mode fills providers CodexBar watches", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: OPENROUTER_PAYLOAD });
    await withCodexbarConfig(dir, ["openrouter"], () =>
      withBinary(fake.bin, async () => {
        const snapshot = await fetchQuota("openrouter", { source: "auto" });
        assert.ok(snapshot);
        assert.equal(snapshot!.provider, "openrouter");
        assert.equal(snapshot!.windows[0]!.usedPercent, 50);
      }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto mode leaves an unwatched provider alone instead of growing an error bar", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: OPENROUTER_PAYLOAD });
    await withCodexbarConfig(dir, ["codex"], () =>
      withBinary(fake.bin, async () => {
        // A plain OpenAI-API session must not sprout "admin key required".
        assert.equal(await fetchQuota("openai", { source: "auto" }), null);
        // Nor is the CLI spawned for it.
        assert.throws(() => readFileSync(fake.runsFile, "utf8"), /ENOENT/);
      }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a named provider bypasses CodexBar's enable switches", async () => {
  const dir = makeTempDir();
  try {
    const fake = writeFakeBinary(dir, { stdout: OPENROUTER_PAYLOAD });
    await withCodexbarConfig(dir, [], () =>
      withBinary(fake.bin, async () => {
        const snapshot = await fetchQuota("openrouter", { source: "auto", explicit: true });
        assert.equal(snapshot!.provider, "openrouter");
      }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("codexbar mode prefers its numbers for a provider it can serve", async () => {
  const dir = makeTempDir();
  try {
    const payload = JSON.stringify([
      { provider: "antigravity", usage: { primary: { usedPercent: 42 } } },
    ]);
    const fake = writeFakeBinary(dir, { stdout: payload });
    await withBinary(fake.bin, async () => {
      const snapshot = await fetchQuota("antigravity", { source: "codexbar" });
      assert.equal(snapshot!.provider, "antigravity");
      assert.equal(snapshot!.windows[0]!.usedPercent, 42);
      assert.equal(snapshot?.source, "codexbar");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexBar's fallback is deliberately allowed to use the built-in fetcher", async () => {
  const dir = makeTempDir();
  try {
    await withBinary(join(dir, "missing-codexbar"), async () => {
      const snapshot = await fetchQuota("claude", {
        source: "codexbar",
        apiKey: "fixture-token",
        force: true,
        fetchImpl: async () => Response.json({ five_hour: { utilization: 13 } }),
      });
      assert.equal(snapshot?.source, "builtin");
      assert.equal(snapshot?.windows[0]?.usedPercent, 13);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ───── Auto registration ───── */

test("auto registration unions pi credentials with CodexBar's enabled providers", () => {
  const dir = makeTempDir();
  const previous = process.env.CODEXBAR_CONFIG;
  try {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({
      providers: [
        { id: "codex", enabled: true },
        { id: "antigravity", enabled: true },
        { id: "openrouter", enabled: true },
      ],
    }));
    process.env.CODEXBAR_CONFIG = path;
    const auth = { "openai-codex": { apiKey: "sk-test" }, mistral: { apiKey: "mk-test" } };
    assert.deepEqual(autoUsageProviders(auth), ["codex", "mistral", "antigravity", "openrouter"]);
    // CodexBar-enabled providers are discovered without a pi credential.
    assert.deepEqual(autoUsageProviders({}), ["codex", "antigravity", "openrouter"]);
    // ...but not when the configured source refuses to run CodexBar.
    assert.deepEqual(autoUsageProviders({}, "builtin"), []);
  } finally {
    if (previous === undefined) delete process.env.CODEXBAR_CONFIG;
    else process.env.CODEXBAR_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
