import { DEFAULT_SETTINGS, PRESETS } from "./metadata.js";
import type { PresetName, SegmentKey, SettingsConfig, SettingsUpdateResult } from "./types.js";

export function createDefaultSettings(): SettingsConfig {
  return structuredClone(DEFAULT_SETTINGS);
}

export function applyPreset(config: SettingsConfig, preset: PresetName): SettingsConfig {
  const next = structuredClone(config);
  next.preset = preset;
  const p = PRESETS[preset];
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
  if (!raw || typeof raw !== "object") {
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
    case "expertZone": {
      const previousWarning = next.contextZones.warning;
      next = setZone(next, "expert", parseInt(value, 10));
      // setZone clamps the sibling threshold; report it so the settings row for
      // `warningZone` shows the value that was actually saved.
      if (next.contextZones.warning !== previousWarning) {
        derivedUpdates.push({ id: "warningZone", value: String(next.contextZones.warning) });
      }
      break;
    }
    case "warningZone": {
      const previousExpert = next.contextZones.expert;
      next = setZone(next, "warning", parseInt(value, 10));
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
  if (!raw || typeof raw !== "object") return segments;
  for (const [key, val] of Object.entries(raw)) {
    if (key in segments && typeof val === "boolean") {
      segments[key as SegmentKey] = val;
    }
  }
  return segments;
}

/**
 * Aliases map a pi provider id to a provider the footer can meter. Shape only:
 * the target is resolved against the built-in provider table at lookup time, so
 * a name this file cannot know (a CodexBar id) is not rejected here.
 */
function validateProviderAliases(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const aliases: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const from = key.trim().toLowerCase();
    const to = typeof value === "string" ? value.trim().toLowerCase() : "";
    // A self-map would shadow the provider's own fetcher with nothing.
    if (!from || !to || from === to) continue;
    aliases[from] = to;
  }
  return aliases;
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
