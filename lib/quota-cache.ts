/**
 * Cross-process cache for quota snapshots.
 *
 * The in-process caches stop one session from asking twice; this one stops a
 * *second* session — or the same one after a restart — from spawning CodexBar
 * again for numbers it already has. Two pi sessions in two panes currently pay
 * for the same CLI call twice, and the CLI is the slow part (0.2–2.3s, ~7.5s for
 * a web-backed provider).
 *
 * Inert by default: without a directory this module reads and writes nothing, so
 * a test that fetches quota never touches a real agent dir. `observability.ts`
 * opts in at startup.
 *
 * A snapshot on disk is a cache entry, never a record: an expired, malformed, or
 * failed entry is a miss. Errors are not written at all — caching a timeout would
 * pin it for a full TTL, which is the rule the in-process cache follows too.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { QuotaSnapshot } from "@juanbenjumea/pi-provider-usage-fetcher";

/** Same window as the in-process cache: the footer refreshes every five minutes. */
const TTL_MS = 5 * 60_000;
/** A snapshot is a few hundred bytes; anything larger is not one. */
const MAX_FILE_BYTES = 64 * 1024;

let cacheDir: string | null = null;

export function setQuotaCacheDir(dir: string | null): void {
  const trimmed = dir?.trim();
  cacheDir = trimmed ? trimmed : null;
}

/** Test-support read: the directory in use, or null when the cache is off. */
export function quotaCacheDir(): string | null {
  return cacheDir;
}

/**
 * Provider ids are ids, not paths. Anything that could climb out of the cache
 * directory is folded into a harmless character rather than rejected, so a
 * weird id still gets a cache file of its own.
 */
function fileFor(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  const safe = normalized.replace(/[^a-z0-9._-]+/g, "-");
  // Keep the readable name for ordinary provider ids, but disambiguate ids
  // that needed sanitizing so two different ids cannot share one cache file.
  const suffix = safe === normalized && normalized ? "" : `-${createHash("sha256").update(normalized).digest("hex").slice(0, 8)}`;
  return join(cacheDir!, `quota-${safe || "unknown"}${suffix}.json`);
}

function isValidWindow(window: unknown): boolean {
  if (!window || typeof window !== "object") return false;
  const w = window as { label?: unknown; usedPercent?: unknown };
  return typeof w.label === "string" && typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent);
}

export async function readCachedQuota(
  provider: string,
  now: number = Date.now(),
): Promise<QuotaSnapshot | null> {
  if (!cacheDir) return null;
  try {
    const raw = await readFile(fileFor(provider), "utf8");
    if (raw.length > MAX_FILE_BYTES) return null;
    const parsed = JSON.parse(raw) as Partial<QuotaSnapshot> | null;
    if (!parsed || typeof parsed.provider !== "string" || !parsed.provider.trim()) return null;
    if (!Array.isArray(parsed.windows) || parsed.windows.length === 0) return null;
    if (!parsed.windows.every(isValidWindow)) return null;
    if (typeof parsed.fetchedAt !== "number" || !Number.isFinite(parsed.fetchedAt)) return null;
    // A failure is not a reading, and an expired entry is not a cache hit.
    if (parsed.error) return null;
    if (now - parsed.fetchedAt >= TTL_MS) return null;
    // A timestamp far in the future (clock skew or a hand-edited file) must not
    // pin an entry forever.
    if (parsed.fetchedAt - now > 60_000) return null;
    return parsed as QuotaSnapshot;
  } catch {
    return null;
  }
}

export async function writeCachedQuota(
  provider: string,
  snapshot: QuotaSnapshot,
  now: number = Date.now(),
): Promise<void> {
  if (!cacheDir) return;
  if (snapshot.error || !Array.isArray(snapshot.windows) || snapshot.windows.length === 0) return;
  if (!snapshot.windows.every(isValidWindow)) return;
  let temp: string | undefined;
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const file = fileFor(provider);
    // Unique per write so two concurrent writes in one process cannot race on
    // the same temporary path.
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    // Write beside the target and rename: a reader in another session sees the
    // old entry or the new one, never a half-written file.
    await writeFile(temp, JSON.stringify({ ...snapshot, fetchedAt: now }), { mode: 0o600 });
    await rename(temp, file);
    temp = undefined;
  } catch {
    if (temp) await rm(temp, { force: true }).catch(() => undefined);
    // A cache that cannot write is a slower footer, not a broken one.
  }
}
