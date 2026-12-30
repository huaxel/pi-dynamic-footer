import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resetCodexbarState } from "../lib/codexbar-quota.ts";
import {
  quotaCacheDir,
  readCachedQuota,
  setQuotaCacheDir,
  writeCachedQuota,
} from "../lib/quota-cache.ts";
import { fetchQuota } from "../lib/quota-provider.ts";

/* ───── Fixtures ───── */

const CLI_ONLY_PAYLOAD = JSON.stringify([
  {
    provider: "antigravity",
    rateWindowLabels: { primary: "Session", secondary: "Weekly" },
    usage: {
      primary: { usedPercent: 9, windowMinutes: 300, resetsAt: null, resetDescription: "in an hour" },
      secondary: { usedPercent: 8, windowMinutes: 10080, resetsAt: null, resetDescription: "tomorrow" },
      tertiary: null,
    },
  },
]);

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-footer-quotacache."));
}

function snapshot(provider = "claude") {
  return {
    provider,
    windows: [{ label: "Session", usedPercent: 9, resetsIn: "1h" }],
    fetchedAt: Date.now(),
  };
}

/** A stand-in binary that prints a canned payload and records its runs. */
function writeFakeBinary(dir: string): { bin: string; runsFile: string } {
  const bin = join(dir, "codexbar");
  const runsFile = join(dir, "runs");
  writeFileSync(
    bin,
    `#!/bin/sh\necho run >> '${runsFile}'\ncat <<'PAYLOAD'\n${CLI_ONLY_PAYLOAD}\nPAYLOAD\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, runsFile };
}

function withCacheDir<T>(dir: string | null, run: () => Promise<T>): Promise<T> {
  setQuotaCacheDir(dir);
  return run().finally(() => setQuotaCacheDir(null));
}

/* ───── Cache mechanics ───── */

test("a fresh snapshot round-trips through the shared cache", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      await writeCachedQuota("claude", snapshot());
      const cached = await readCachedQuota("claude");
      assert.equal(cached?.windows[0]?.usedPercent, 9);
      assert.equal(readdirSync(dir).length, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent writes leave one valid snapshot and no temp files", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          writeCachedQuota("claude", {
            ...snapshot(),
            windows: [{ label: "Session", usedPercent: index, resetsIn: "1h" }],
          })),
      );
      const cached = await readCachedQuota("claude");
      assert.equal(cached?.windows.length, 1);
      assert.deepEqual(readdirSync(dir), ["quota-claude.json"]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired entry is a miss", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      const now = Date.now();
      await writeCachedQuota("claude", snapshot(), now);
      // Still inside the window...
      assert.ok(await readCachedQuota("claude", now + 60_000));
      // ...and past it, the entry is gone rather than stale.
      assert.equal(await readCachedQuota("claude", now + 5 * 60_000), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failures and empty readings are never written", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      await writeCachedQuota("claude", { ...snapshot(), windows: [], error: "HTTP 401" });
      await writeCachedQuota("codex", { ...snapshot("codex"), windows: [] });
      assert.deepEqual(readdirSync(dir), []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed or failed entry on disk is a miss, not a throw", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      writeFileSync(join(dir, "quota-claude.json"), "{not json");
      assert.equal(await readCachedQuota("claude"), null);

      // A hand-edited error entry must not become a reading either.
      writeFileSync(
        join(dir, "quota-codex.json"),
        JSON.stringify({ ...snapshot("codex"), error: "HTTP 500" }),
      );
      assert.equal(await readCachedQuota("codex"), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a provider id cannot escape the cache directory", async () => {
  const dir = makeTempDir();
  try {
    await withCacheDir(dir, async () => {
      await writeCachedQuota("../../escape", snapshot("escape"));
      const files = readdirSync(dir);
      assert.equal(files.length, 1);
      assert.match(files[0]!, /^quota-[a-z0-9._-]+\.json$/);
      assert.ok(!existsSync(join(dir, "..", "escape")));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the cache is off, and nothing is written, without a directory", async () => {
  const dir = makeTempDir();
  try {
    setQuotaCacheDir(null);
    assert.equal(quotaCacheDir(), null);
    await writeCachedQuota("claude", snapshot());
    assert.equal(await readCachedQuota("claude"), null);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ───── Wiring: a second session must not need the CLI ───── */

test("fetchQuota serves a second call from disk once the CLI is gone", async () => {
  const dir = makeTempDir();
  const binaryDir = makeTempDir();
  const cacheDir = join(dir, "cache");
  const runs = join(binaryDir, "runs");
  const previousBin = process.env.PI_OBS_CODEXBAR_BIN;
  try {
    const { bin } = writeFakeBinary(binaryDir);
    process.env.PI_OBS_CODEXBAR_BIN = bin;
    resetCodexbarState();

    await withCacheDir(cacheDir, async () => {
      // First session: a real reading, written back for the next one.
      const first = await fetchQuota("antigravity", { source: "codexbar", force: true });
      assert.equal(first?.windows.length, 2);
      assert.equal(readdirSync(cacheDir).length, 1);

      // Antigravity has no built-in fetcher, so local credentials cannot
      // satisfy the deliberate CodexBar miss.
      rmSync(bin);
      resetCodexbarState();
      const second = await fetchQuota("antigravity", { source: "codexbar" });
      assert.equal(second?.windows[0]?.label, "Session");
      assert.deepEqual(second?.windows, first?.windows);
      // The entry carries the time it was written, not the time it was read.
      assert.ok(typeof second?.fetchedAt === "number");

      // Without the cache the same call reports the failure instead.
      setQuotaCacheDir(null);
      const uncached = await fetchQuota("antigravity", { source: "codexbar" });
      assert.ok(uncached === null || uncached.error, "expected no reading without the cache");
    });

    assert.equal(existsSync(runs), true);
  } finally {
    if (previousBin === undefined) delete process.env.PI_OBS_CODEXBAR_BIN;
    else process.env.PI_OBS_CODEXBAR_BIN = previousBin;
    resetCodexbarState();
    setQuotaCacheDir(null);
    rmSync(dir, { recursive: true, force: true });
    rmSync(binaryDir, { recursive: true, force: true });
  }
});
