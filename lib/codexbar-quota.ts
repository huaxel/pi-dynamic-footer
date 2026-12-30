/**
 * CodexBar CLI adapter — quota snapshots for providers the shared fetcher
 * cannot reach.
 *
 * CodexBar (https://codexbar.app) knows ~110 providers, including the ones pi
 * exposes (`openrouter`, `deepseek`, `huggingface`, `xai`, …) that
 * @juanbenjumea/pi-provider-usage-fetcher has no fetcher for. It is a fallback,
 * never a replacement: several of its strategies are macOS-only web flows
 * (`mistral`, `zai`, `grok` answer "requires web support" on Linux) while the
 * shared fetcher already reads those providers' real APIs.
 *
 * Everything here is best-effort by design: a missing binary, an unknown
 * provider id, or an unreadable config yields `null`, and the caller decides
 * whether silence or an error bar is the honest answer.
 */

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import {
  clampPercent,
  formatResetTime,
  type QuotaSnapshot,
  type QuotaWindow,
} from "@juanbenjumea/pi-provider-usage-fetcher";

const execFileAsync = promisify(execFile);

/**
 * Provider ids CodexBar 0.84.0 accepts (`codexbar usage --help`). Kept as a
 * set on purpose: CodexBar does not fail fast for an id it does not know — it
 * hangs until the caller's timeout — so an id must be recognized here before a
 * process is spawned. Refresh this list when CodexBar adds providers.
 */
const CODEXBAR_PROVIDER_IDS: readonly string[] = [
  "codex", "openai", "azure-openai", "claude", "clinepass", "cursor", "opencode",
  "opencodego", "alibaba-coding-plan", "alibaba-token-plan", "qwen-cloud", "factory",
  "fireworks", "gemini", "antigravity", "copilot", "devin", "zai", "minimax", "manus",
  "kimi", "kilo", "kiro", "vertexai", "augment", "jetbrains", "moonshot", "amp",
  "t3chat", "langdock", "ollama", "synthetic", "openrouter", "elevenlabs", "warp",
  "windsurf", "zed", "perplexity", "mimo", "doubao", "sakana", "abacusai", "mistral",
  "deepseek", "deepinfra", "codebuff", "venice", "commandcode", "qoder", "stepfun",
  "bedrock", "grok", "groqcloud", "llmproxy", "litellm", "bifrost", "aixy", "deepgram",
  "soniox", "poe", "chutes", "neuralwatt", "helmcode", "clawrouter", "longcat",
  "sub2api", "wayfinder", "zenmux", "aiand", "zoommate", "xai", "xapi", "notion",
  "ibmbob", "nous", "muse", "coderabbit", "replicate", "huggingface", "raycast", "pi",
  "v0", "typesafe", "hyper", "gitkraken", "futureagi", "devpass", "atlascloud", "vercel",
  "llmman", "xkiro", "museai", "lithosai", "workbuddy", "tavily", "linkup", "tinyapi",
  "exa", "cosmic", "aerostack", "sailresearch", "sofya", "fal", "flora", "parallel",
  "claudeplatform", "munito", "traecn", "chatbox", "abliteration", "opendesign",
  "siliconflow", "tripo",
];

const CODEXBAR_ID_SET = new Set(CODEXBAR_PROVIDER_IDS);

/**
 * Provider identities in one place: CodexBar id, the footer/fetcher key it
 * renders as, and any other pi ids that mean the same meter.
 *
 * Both directions are built from this table so the forward and reverse lookups
 * cannot drift apart.
 */
const PROVIDER_MAPPINGS: ReadonlyArray<{
  codexbar: string;
  footer: string;
  aliases?: readonly string[];
}> = [
  { codexbar: "claude", footer: "claude", aliases: ["anthropic"] },
  { codexbar: "codex", footer: "codex", aliases: ["openai-codex"] },
  { codexbar: "opencodego", footer: "opencode-go" },
  { codexbar: "opencode", footer: "opencode" },
  { codexbar: "copilot", footer: "copilot", aliases: ["github-copilot"] },
  { codexbar: "kimi", footer: "kimi", aliases: ["kimi-coding"] },
  { codexbar: "clinepass", footer: "cline-pass" },
  { codexbar: "gemini", footer: "gemini", aliases: ["google-gemini-cli"] },
  { codexbar: "vertexai", footer: "google-vertex" },
  { codexbar: "vercel", footer: "vercel-ai-gateway" },
  { codexbar: "bedrock", footer: "amazon-bedrock" },
  { codexbar: "azure-openai", footer: "azure" },
  { codexbar: "moonshot", footer: "moonshotai", aliases: ["moonshotai-cn"] },
  { codexbar: "minimax", footer: "minimax", aliases: ["minimax-cn"] },
  { codexbar: "zai", footer: "zai", aliases: ["zai-coding-cn"] },
];

const PI_TO_CODEXBAR: Record<string, string> = {};
const CODEXBAR_TO_PI: Record<string, string> = {};
for (const mapping of PROVIDER_MAPPINGS) {
  CODEXBAR_TO_PI[mapping.codexbar] = mapping.footer;
  PI_TO_CODEXBAR[mapping.footer] = mapping.codexbar;
  for (const alias of mapping.aliases ?? []) PI_TO_CODEXBAR[alias] = mapping.codexbar;
}

/** The CodexBar provider id for a pi provider, or null when CodexBar cannot serve it. */
export function codexbarProviderId(piProvider: string): string | null {
  if (typeof piProvider !== "string") return null;
  const normalized = piProvider.trim().toLowerCase();
  if (!normalized) return null;
  const id = Object.hasOwn(PI_TO_CODEXBAR, normalized) ? PI_TO_CODEXBAR[normalized]! : normalized;
  return CODEXBAR_ID_SET.has(id) ? id : null;
}

/** The footer key for a CodexBar provider id (identity when the ids agree). */
export function piProviderFromCodexbar(codexbarId: string): string {
  if (typeof codexbarId !== "string") return "";
  const id = codexbarId.trim().toLowerCase();
  return Object.hasOwn(CODEXBAR_TO_PI, id) ? CODEXBAR_TO_PI[id]! : id;
}

/**
 * The config file CodexBar itself would read, mirroring
 * `CodexBarConfigStore.defaultURL`: `CODEXBAR_CONFIG`, then
 * `$XDG_CONFIG_HOME/codexbar/config.json`, then `~/.config/codexbar/config.json`
 * when it exists, then the legacy `~/.codexbar/config.json`.
 */
export function codexbarConfigPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env.CODEXBAR_CONFIG?.trim();
  if (override) return expandTilde(override, home);
  const xdgHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgHome) return join(expandTilde(xdgHome, home), "codexbar", "config.json");
  const xdgDefault = join(home, ".config", "codexbar", "config.json");
  if (existsSync(xdgDefault)) return xdgDefault;
  return join(home, ".codexbar", "config.json");
}

function expandTilde(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * Providers CodexBar has enabled, as footer keys.
 *
 * This is discovery only: it reads the same config the CLI honors, so a
 * provider authenticated through CodexBar alone (a browser cookie, an OAuth
 * file) can get a bar without a credential in pi's own auth store. Failures are
 * silent — an unreadable config means "nothing to add", never an error bar.
 */
export function readCodexbarEnabledProviders(options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
} = {}): string[] {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(codexbarConfigPath(env, home), "utf8"));
  } catch {
    return [];
  }
  const providers = (config as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(providers)) return [];

  const keys: string[] = [];
  for (const entry of providers) {
    if (!entry || typeof entry !== "object") continue;
    const { id, enabled } = entry as { id?: unknown; enabled?: unknown };
    if (typeof id !== "string" || !id.trim()) continue;
    // Absent `enabled` means enabled: CodexBar writes only the opt-out.
    if (enabled === false) continue;
    const key = piProviderFromCodexbar(id);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * Whether CodexBar is watching this provider.
 *
 * The footer's implicit activation follows these switches: an unmetered
 * provider becoming the active model must not grow an error bar ("OpenAI API
 * credit balance endpoint returned HTTP 403") for a provider the user never
 * asked CodexBar to track. Naming a provider explicitly bypasses this.
 */
export function isCodexbarEnabled(piProvider: string, options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
} = {}): boolean {
  const id = codexbarProviderId(piProvider);
  if (!id) return false;
  return readCodexbarEnabledProviders(options).includes(piProviderFromCodexbar(id));
}

/* ───── Binary lookup ───── */

let binaryCache: { bin: string | null } | null = null;

/**
 * The CodexBar executable, or null when it is not installed.
 *
 * `PI_OBS_CODEXBAR_BIN` overrides the lookup (an absolute path, useful for a
 * pinned version). A negative result is cached for the process: pi sessions are
 * long-lived and this runs on every refresh.
 */
export function codexbarBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (binaryCache) return binaryCache.bin;
  const override = env.PI_OBS_CODEXBAR_BIN?.trim();
  const found = override
    ? (isExecutable(override) ? override : null)
    : findOnPath("codexbar", env);
  binaryCache = { bin: found };
  return found;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH ?? "";
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/* ───── Payload mapping ───── */

export interface CodexbarFetchOptions {
  /** Kill the CLI after this long. Default 15000 ms. */
  timeoutMs?: number;
  /** Bypass the adapter's own cache. */
  force?: boolean;
  /** Executable lookup environment (tests). */
  env?: NodeJS.ProcessEnv;
}

// CodexBar's web-backed providers are slow (Antigravity measured ~7.5s), so a
// tighter default would turn real readings into spurious timeouts.
const DEFAULT_TIMEOUT_MS = 15_000;
const CACHE_TTL = 60_000;
const CACHE_MAX_ENTRIES = 32;
const MAX_ERROR_CHARS = 200;

interface CodexbarUsage {
  primary?: unknown;
  secondary?: unknown;
  tertiary?: unknown;
  details?: unknown;
}

interface CodexbarEntry {
  provider?: unknown;
  usage?: unknown;
  rateWindowLabels?: unknown;
  error?: unknown;
}

const cache = new Map<string, QuotaSnapshot>();
const inFlight = new Map<string, Promise<QuotaSnapshot>>();

/**
 * Fetch a provider's usage through CodexBar.
 *
 * Returns null when CodexBar cannot serve the provider at all (unknown id, no
 * binary) so a caller can keep its own "unknown provider" answer. A provider
 * CodexBar tried and failed on becomes a snapshot carrying that error.
 */
export async function fetchCodexbarUsage(
  piProvider: string,
  options: CodexbarFetchOptions = {},
): Promise<QuotaSnapshot | null> {
  const id = codexbarProviderId(piProvider);
  if (!id) return null;
  const bin = codexbarBinary(options.env ?? process.env);
  if (!bin) return null;

  const cached = cache.get(id);
  if (cached && !options.force && Date.now() - cached.fetchedAt < CACHE_TTL) return cached;

  const pending = inFlight.get(id);
  if (pending) return pending;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const childEnv = options.env ?? process.env;
  const promise = runCodexbar(bin, id, timeoutMs, childEnv).then((snapshot) => {
    if (!snapshot.error) remember(id, snapshot);
    return snapshot;
  }).finally(() => {
    inFlight.delete(id);
  });
  inFlight.set(id, promise);
  return promise;
}

function remember(id: string, snapshot: QuotaSnapshot): void {
  cache.set(id, snapshot);
  const cutoff = Date.now() - CACHE_TTL;
  for (const [key, entry] of cache) {
    if (entry.fetchedAt < cutoff) cache.delete(key);
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of cache) {
      if (entry.fetchedAt < oldest) {
        oldest = entry.fetchedAt;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    cache.delete(oldestKey);
  }
}

async function runCodexbar(
  bin: string,
  id: string,
  timeoutMs: number,
  childEnv: NodeJS.ProcessEnv,
): Promise<QuotaSnapshot> {
  try {
    const { stdout } = await execFileAsync(
      bin,
      ["usage", "--provider", id, "--format", "json", "--no-color"],
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        // The CLI resolves credentials from the same env pi inherits.
        env: childEnv,
      },
    );
    return parseCodexbarOutput(id, stdout);
  } catch (error) {
    const failure = error as { stdout?: unknown; stderr?: unknown; killed?: unknown; message?: unknown };
    // CodexBar exits 1 on a provider failure but still prints the JSON payload,
    // so the output matters more than the exit code.
    if (typeof failure.stdout === "string" && failure.stdout.trim()) {
      return parseCodexbarOutput(id, failure.stdout);
    }
    if (failure.killed === true) {
      return errorSnapshot(id, `codexbar timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    const stderr = typeof failure.stderr === "string" ? failure.stderr.trim().split("\n").at(-1) : "";
    const message = stderr || (typeof failure.message === "string" ? failure.message : "") || "codexbar failed";
    return errorSnapshot(id, message);
  }
}

/** Parse `codexbar usage --format json` output into a snapshot. Exported for tests. */
export function parseCodexbarOutput(id: string, stdout: string): QuotaSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return errorSnapshot(id, "invalid codexbar output");
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const wanted = id.trim().toLowerCase();
  const entry = entries.find(
    (candidate): candidate is CodexbarEntry =>
      Boolean(candidate) && typeof candidate === "object" &&
      typeof (candidate as CodexbarEntry).provider === "string" &&
      ((candidate as CodexbarEntry).provider as string).trim().toLowerCase() === wanted,
  ) ?? entries.find((candidate): candidate is CodexbarEntry => Boolean(candidate) && typeof candidate === "object");
  if (!entry) return errorSnapshot(id, "invalid codexbar output");

  const message = errorMessage(entry.error);
  if (message) return errorSnapshot(id, message);

  const usage = entry.usage && typeof entry.usage === "object" ? (entry.usage as CodexbarUsage) : {};
  const labels = entry.rateWindowLabels && typeof entry.rateWindowLabels === "object"
    ? (entry.rateWindowLabels as Record<string, unknown>)
    : {};
  const windows = codexbarWindows(usage, labels);
  return {
    // CodexBar's id is already the name the footer tag expects.
    provider: typeof entry.provider === "string" ? entry.provider : id,
    windows,
    fetchedAt: Date.now(),
  };
}

function errorMessage(error: unknown): string | null {
  if (typeof error === "string") return error.trim() ? truncate(error.trim()) : "codexbar failed";
  if (!error || typeof error !== "object") return null;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string" || !message.trim()) return "codexbar failed";
  return truncate(message.trim());
}

function errorSnapshot(id: string, message: string): QuotaSnapshot {
  return { provider: id, windows: [], error: truncate(message), fetchedAt: Date.now() };
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

const WINDOW_SLOTS = ["primary", "secondary", "tertiary"] as const;

/**
 * CodexBar's quota windows as the footer's.
 *
 * Its `primary`/`secondary`/`tertiary` slots carry `usedPercent`, `resetsAt`,
 * and `windowMinutes`; CodexBar's own labels (`Session`, `Weekly`) are
 * preferred over a derived one because they are what the CodexBar app shows.
 */
export function codexbarWindows(usage: unknown, labels: Record<string, unknown> = {}): QuotaWindow[] {
  if (!usage || typeof usage !== "object") return [];
  const source = usage as Record<string, unknown>;
  const windows: QuotaWindow[] = [];

  for (const slot of WINDOW_SLOTS) {
    const raw = source[slot];
    if (!raw || typeof raw !== "object") continue;
    const window = raw as { usedPercent?: unknown; windowMinutes?: unknown; resetsAt?: unknown; resetDescription?: unknown };
    if (typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;

    const label = typeof labels[slot] === "string" && labels[slot].trim()
      ? labels[slot].trim()
      : windowLabel(window.windowMinutes) ?? capitalize(slot);
    const resetsAt = typeof window.resetsAt === "string" ? window.resetsAt : null;
    const resetsIn = resetCountdown(resetsAt);

    windows.push({
      label,
      usedPercent: clampPercent(window.usedPercent),
      ...(resetsIn ? { resetsIn } : {}),
      resetsAt,
      resetDescription: typeof window.resetDescription === "string" ? window.resetDescription : null,
      slot,
    });
  }

  return windows.length > 0 ? windows : creditWindows(source);
}

function windowLabel(minutes: unknown): string | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes === 60 * 24 * 7) return "Week";
  if (minutes % (60 * 24) === 0) return `${minutes / (60 * 24)}d`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours}h`;
}

function resetCountdown(resetsAt: string | null): string | undefined {
  if (!resetsAt) return undefined;
  const date = new Date(resetsAt);
  if (!Number.isFinite(date.getTime())) return undefined;
  return formatResetTime(date);
}

function capitalize(slot: string): string {
  return slot.charAt(0).toUpperCase() + slot.slice(1);
}

/**
 * Credit-style providers (OpenRouter, Hugging Face, …) report no percent
 * windows, only `details` rows such as `Used $19.67` / `Total added $20.00`.
 * Turning that into a used/total bar keeps an auto-registered bar from
 * rendering as nothing; anything unparseable stays windowless rather than
 * inventing a number.
 */
function creditWindows(usage: Record<string, unknown>): QuotaWindow[] {
  if (!Array.isArray(usage.details)) return [];
  for (const detail of usage.details) {
    if (!detail || typeof detail !== "object") continue;
    const { title, rows } = detail as { title?: unknown; rows?: unknown };
    if (!Array.isArray(rows)) continue;
    let used: number | undefined;
    let total: number | undefined;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const { label, value } = row as { label?: unknown; value?: unknown };
      if (typeof label !== "string") continue;
      const amount = typeof value === "number" && Number.isFinite(value)
        ? value
        : typeof value === "string"
          ? parseAmount(value)
          : undefined;
      if (amount === undefined) continue;
      const name = label.trim().toLowerCase();
      if (name === "used" || name === "spent") used = amount;
      else if (name === "total" || name === "limit" || name === "total added" || name === "budget") total = amount;
    }
    if (used !== undefined && total !== undefined && total > 0) {
      return [{
        label: typeof title === "string" && title.trim() ? title.trim() : "Credits",
        usedPercent: clampPercent((used / total) * 100),
      }];
    }
  }
  return [];
}

/** `$19.67`, `€1,234.50`, `1 234`, `1.234,50` → number; anything else undefined. */
function parseAmount(value: string): number | undefined {
  let cleaned = value.replace(/[^\d.,-]/g, "");
  if (!cleaned) return undefined;
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      // European style: dots group thousands, comma is the decimal separator.
      cleaned = cleaned.replace(/\./g, "").replace(/,/g, ".");
    } else {
      cleaned = cleaned.replace(/,/g, "");
    }
  } else if (lastComma >= 0) {
    const commaCount = cleaned.split(",").length - 1;
    const decimals = cleaned.length - lastComma - 1;
    // `1,234` and `1,234,567` group thousands; `12,5` is a decimal comma.
    cleaned = commaCount > 1 || decimals === 3
      ? cleaned.replace(/,/g, "")
      : cleaned.replace(",", ".");
  }
  const amount = Number(cleaned);
  return Number.isFinite(amount) ? amount : undefined;
}

/** Test-support: drop memoized binary lookup and cached snapshots. */
export function resetCodexbarState(): void {
  binaryCache = null;
  cache.clear();
  inFlight.clear();
}
