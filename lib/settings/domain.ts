import { DEFAULT_SETTINGS, PRESETS } from "./metadata.js";
import type { PresetName, SegmentKey, SettingsConfig, SettingsUpdateResult } from "./types.js";

export function createDefaultSettings(): SettingsConfig {
  return structuredClone(DEFAULT_SETTINGS);
}

export function applyPreset(config: SettingsConfig, preset: PresetName): SettingsConfig {
  const next = structuredClone(config);
  const p = PRESETS[preset];
  if (!p) return next;
  next.preset = preset;
  for (const [key, val] of Object.entries(p) as [SegmentKey, boolean][]) {
    next.segments[key] = val;
  }
  return next;
}

export function toggleSegment(config: SettingsConfig, key: SegmentKey): SettingsConfig {
  const next = structuredClone(config);
  next.segments[key] = !next.segments[key];
  return next;
}

export function setSegment(
  config: SettingsConfig,
  key: SegmentKey,
  value: boolean,
): SettingsConfig {
  const next = structuredClone(config);
  next.segments[key] = value;
  return next;
}

export function setZone(
  config: SettingsConfig,
  key: "expert" | "warning",
  value: number,
): SettingsConfig {
  const next = structuredClone(config);
  if (Number.isFinite(value)) {
    next.contextZones[key] = Math.max(0, Math.min(100, value));
  }
  // Ensure expert <= warning
  if (next.contextZones.expert > next.contextZones.warning) {
    if (key === "expert") {
      next.contextZones.warning = next.contextZones.expert;
    } else {
      next.contextZones.expert = next.contextZones.warning;
    }
  }
  return next;
}

export function validateSettings(raw: unknown): SettingsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createDefaultSettings();
  }
  const r = raw as Record<string, unknown>;

  const preset = isPresetName(r.preset) ? r.preset : DEFAULT_SETTINGS.preset;
  const segments = validateSegments(r.segments);
  const contextZones = validateZones(r.contextZones);
  const showFullPath = typeof r.showFullPath === "boolean"
    ? r.showFullPath
    : DEFAULT_SETTINGS.showFullPath;
  const footerEnabled = typeof r.footerEnabled === "boolean"
    ? r.footerEnabled
    : DEFAULT_SETTINGS.footerEnabled;
  const providerAliases = validateProviderAliases(r.providerAliases);

  return { version: 1, preset, segments, contextZones, showFullPath, footerEnabled, providerAliases };
}

export function migrateSettings(raw: unknown): SettingsConfig {
  const validated = validateSettings(raw);
  // If we ever need version migrations, add them here
  return validated;
}

/**
 * What a project file may say.
 *
 * Deliberately not `Partial<SettingsConfig>`: the nested maps are partial too,
 * so a project that only cares about `tps` says exactly that and inherits every
 * other segment from the global file. Absent keys must stay absent, which is why
 * this cannot reuse `validateSettings` — that one fills defaults.
 */
export interface SettingsOverride {
  preset?: PresetName;
  segments?: Partial<Record<SegmentKey, boolean>>;
  contextZones?: Partial<{ expert: number; warning: number }>;
  showFullPath?: boolean;
  footerEnabled?: boolean;
  // Null removes a global alias without disabling built-in provider mappings.
  providerAliases?: Record<string, string | null>;
}

/** The keys a project file actually sets, validated; unknown keys are dropped. */
export function validateSettingsOverride(raw: unknown): SettingsOverride {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const override: SettingsOverride = {};

  if (isPresetName(r.preset)) override.preset = r.preset;
  if (hasOwn(r, "segments") && r.segments && typeof r.segments === "object" && !Array.isArray(r.segments)) {
    const segments: Partial<Record<SegmentKey, boolean>> = {};
    for (const [key, value] of Object.entries(r.segments as Record<string, unknown>)) {
      if (!isSegmentKey(key) || typeof value !== "boolean") continue;
      segments[key] = value;
    }
    if (Object.keys(segments).length > 0) override.segments = segments;
  }
  if (hasOwn(r, "contextZones") && r.contextZones && typeof r.contextZones === "object" && !Array.isArray(r.contextZones)) {
    const zones: Partial<{ expert: number; warning: number }> = {};
    const z = r.contextZones as Record<string, unknown>;
    for (const key of ["expert", "warning"] as const) {
      if (typeof z[key] === "number" && Number.isFinite(z[key])) {
        zones[key] = clamp(0, z[key] as number, 100);
      }
    }
    if (Object.keys(zones).length > 0) override.contextZones = zones;
  }
  if (typeof r.showFullPath === "boolean") override.showFullPath = r.showFullPath;
  if (typeof r.footerEnabled === "boolean") override.footerEnabled = r.footerEnabled;
  if (hasOwn(r, "providerAliases")) {
    const aliases = validateProviderAliases(r.providerAliases, true);
    if (Object.keys(aliases).length > 0) override.providerAliases = aliases;
  }

  return override;
}

/**
 * Lay a project file over the global config.
 *
 * A preset is applied first so that an explicit `segments` entry beside it wins:
 * `{"preset": "minimal", "segments": {"tps": true}}` means what it looks like.
 */
export function mergeSettings(base: SettingsConfig, override: SettingsOverride): SettingsConfig {
  let next = structuredClone(base);
  if (override.preset) next = applyPreset(next, override.preset);
  if (override.segments) {
    for (const [key, value] of Object.entries(override.segments)) {
      if (isSegmentKey(key) && typeof value === "boolean") next.segments[key] = value;
    }
  }
  if (override.contextZones) {
    next.contextZones = { ...next.contextZones, ...override.contextZones };
    // The expert threshold cannot sit above the warning one; clamp the half that
    // was overridden rather than moving the inherited value out of the way.
    if (next.contextZones.expert > next.contextZones.warning) {
      if (override.contextZones.expert !== undefined) next.contextZones.expert = next.contextZones.warning;
      else next.contextZones.warning = next.contextZones.expert;
    }
  }
  if (typeof override.showFullPath === "boolean") next.showFullPath = override.showFullPath;
  if (typeof override.footerEnabled === "boolean") next.footerEnabled = override.footerEnabled;
  if (override.providerAliases) {
    const aliases = new Map(Object.entries(next.providerAliases ?? {}));
    for (const [from, to] of Object.entries(override.providerAliases)) {
      if (to === null) aliases.delete(from);
      else if (typeof to === "string" && from !== to) aliases.set(from, to);
    }
    next.providerAliases = Object.fromEntries(aliases);
  }
  return next;
}

/**
 * The override that reproduces `config` from `base`.
 *
 * A project file is overrides, so saving the merged config into it would freeze
 * every inherited key at its current global value the first time the user
 * toggles one setting — the project would stop following global changes it never
 * mentioned. This keeps the file a delta instead.
 *
 * `mergeSettings` applies a preset to every segment before the explicit ones, so
 * the comparison starts from that same post-preset state: a segment the preset
 * flipped and the user flipped back is still a difference and must be written.
 *
 * An explicit alias removal stays written even if the global file has no
 * matching alias today, so a later global addition does not undo the removal.
 */
export function settingsToOverride(
  base: SettingsConfig,
  config: SettingsConfig,
  previousAliases?: SettingsOverride["providerAliases"],
): SettingsOverride {
  const presetChanged = config.preset !== base.preset;
  const effective = presetChanged ? applyPreset(base, config.preset) : base;
  const override: SettingsOverride = {};
  if (presetChanged) override.preset = config.preset;

  const segments: Partial<Record<SegmentKey, boolean>> = {};
  for (const key of Object.keys(effective.segments) as SegmentKey[]) {
    if (config.segments[key] !== effective.segments[key]) {
      segments[key] = config.segments[key];
    }
  }
  if (Object.keys(segments).length > 0) override.segments = segments;

  const zones: Partial<{ expert: number; warning: number }> = {};
  if (config.contextZones.expert !== effective.contextZones.expert) {
    zones.expert = config.contextZones.expert;
  }
  if (config.contextZones.warning !== effective.contextZones.warning) {
    zones.warning = config.contextZones.warning;
  }
  if (Object.keys(zones).length > 0) override.contextZones = zones;

  if (config.showFullPath !== effective.showFullPath) {
    override.showFullPath = config.showFullPath;
  }
  if (config.footerEnabled !== effective.footerEnabled) {
    override.footerEnabled = config.footerEnabled;
  }

  const aliases = new Map<string, string | null>();
  const inherited = new Map(Object.entries(effective.providerAliases ?? {}));
  const current = new Map(Object.entries(config.providerAliases ?? {}));
  for (const [from, to] of current) {
    if (inherited.get(from) !== to) aliases.set(from, to);
  }
  for (const from of inherited.keys()) {
    if (!current.has(from)) aliases.set(from, null);
  }
  for (const [from, to] of Object.entries(previousAliases ?? {})) {
    if (to === null && !current.has(from)) aliases.set(from, null);
  }
  if (aliases.size > 0) override.providerAliases = Object.fromEntries(aliases);

  return override;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isSegmentKey(key: string): key is SegmentKey {
  return Object.hasOwn(DEFAULT_SETTINGS.segments, key);
}

export function updateSetting(
  config: SettingsConfig,
  id: string,
  value: string,
): SettingsUpdateResult {
  let next = structuredClone(config);
  const derivedUpdates: Array<{ id: string; value: string }> = [];

  switch (id) {
    case "preset": {
      if (isPresetName(value)) {
        next = applyPreset(next, value);
        for (const key of Object.keys(next.segments) as SegmentKey[]) {
          derivedUpdates.push({ id: key, value: next.segments[key] ? "true" : "false" });
        }
      }
      break;
    }
    case "modelThink":
    case "provider":
    case "runtime":
    case "pwd":
    case "git":
    case "contextUsage":
    case "contextProgress":
    case "contextPercentage":
    case "contextNumbers":
    case "tokens":
    case "tps":
    case "cost":
    case "cache":
    case "turnCount":
    case "usageBars": {
      next = setSegment(next, id, value === "true");
      // Context sub-toggle dependency: if contextUsage is turned off, children are hidden
      if (id === "contextUsage" && value === "false") {
        for (const child of [
          "contextProgress",
          "contextPercentage",
          "contextNumbers",
        ] as SegmentKey[]) {
          next.segments[child] = false;
          derivedUpdates.push({ id: child, value: "false" });
        }
      }
      break;
    }
    case "showFullPath": {
      next.showFullPath = value === "true";
      break;
    }
    case "footerEnabled": {
      next.footerEnabled = value === "true";
      break;
    }
    case "expertZone": {
      const previousWarning = next.contextZones.warning;
      next = setZone(next, "expert", parseZoneValue(value));
      // setZone clamps the sibling threshold; report it so the settings row for
      // `warningZone` shows the value that was actually saved.
      if (next.contextZones.warning !== previousWarning) {
        derivedUpdates.push({ id: "warningZone", value: String(next.contextZones.warning) });
      }
      break;
    }
    case "warningZone": {
      const previousExpert = next.contextZones.expert;
      next = setZone(next, "warning", parseZoneValue(value));
      if (next.contextZones.expert !== previousExpert) {
        derivedUpdates.push({ id: "expertZone", value: String(next.contextZones.expert) });
      }
      break;
    }
  }

  return { config: next, derivedUpdates };
}

function isPresetName(v: unknown): v is PresetName {
  return v === "minimal" || v === "standard" || v === "verbose" || v === "performance";
}

function validateSegments(raw: unknown): Record<SegmentKey, boolean> {
  const segments = { ...DEFAULT_SETTINGS.segments };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return segments;
  for (const [key, val] of Object.entries(raw)) {
    if (isSegmentKey(key) && typeof val === "boolean") {
      segments[key] = val;
    }
  }
  return segments;
}

function parseZoneValue(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

/**
 * Aliases map a pi provider id to a provider the footer can meter. Shape only:
 * the target is resolved against the built-in provider table at lookup time, so
 * a name this file cannot know (a CodexBar id) is not rejected here.
 */
function validateProviderAliases(raw: unknown): Record<string, string>;
function validateProviderAliases(raw: unknown, allowRemovals: true): Record<string, string | null>;
function validateProviderAliases(raw: unknown, allowRemovals = false): Record<string, string | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const aliases = new Map<string, string | null>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const from = key.trim().toLowerCase();
    if (!from) continue;
    if (allowRemovals && value === null) {
      aliases.set(from, null);
      continue;
    }
    const to = typeof value === "string" ? value.trim().toLowerCase() : "";
    // A self-map would shadow the provider's own fetcher with nothing.
    if (to && from !== to) aliases.set(from, to);
  }
  return Object.fromEntries(aliases);
}

function validateZones(raw: unknown): { expert: number; warning: number } {
  const zones = { ...DEFAULT_SETTINGS.contextZones };
  if (!raw || typeof raw !== "object") return zones;
  const r = raw as Record<string, unknown>;

  if (typeof r.expert === "number" && Number.isFinite(r.expert)) {
    zones.expert = clamp(0, r.expert, 100);
  }
  if (typeof r.warning === "number" && Number.isFinite(r.warning)) {
    zones.warning = clamp(0, r.warning, 100);
  }

  // Ensure expert <= warning
  if (zones.expert > zones.warning) {
    const avg = Math.round((zones.expert + zones.warning) / 2);
    zones.expert = avg;
    zones.warning = avg;
  }

  return zones;
}

function clamp(min: number, val: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}
