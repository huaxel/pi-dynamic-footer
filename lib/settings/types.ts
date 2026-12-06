export type SegmentKey =
  | "modelThink"
  | "provider"
  | "runtime"
  | "pwd"
  | "git"
  | "contextUsage"
  | "contextProgress"
  | "contextPercentage"
  | "contextNumbers"
  | "tokens"
  | "tps"
  | "cost"
  | "cache"
  | "turnCount"
  | "usageBars";

export type PresetName = "minimal" | "standard" | "verbose" | "performance";

export interface SettingsConfig {
  version: number;
  preset: PresetName;
  segments: Record<SegmentKey, boolean>;
  contextZones: { expert: number; warning: number };
  /** Show the abbreviated home-relative full path instead of the basename. */
  showFullPath?: boolean;
  /** Whether the observability footer is installed at session start. */
  footerEnabled?: boolean;
  /**
   * Extra pi-provider-id → metered-provider mappings, applied before the
   * built-in ones, so a pi extension that registers a new provider id gets a
   * quota bar without waiting for a release. Keys are pi provider ids; values
   * name a provider the footer can meter.
   */
  providerAliases?: Record<string, string>;
}

export interface SettingsListItem {
  id: string;
  label: string;
  description: string;
  currentValue: string;
  values: string[];
}

export interface SettingsUpdateResult {
  config: SettingsConfig;
  derivedUpdates: Array<{ id: string; value: string }>;
}

export interface SegmentMetadata {
  id: SegmentKey;
  label: string;
  description: string;
}
