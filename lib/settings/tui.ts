import { SEGMENT_METADATA, ZONE_VALUE_OPTIONS } from "./metadata.js";
import type { SettingsConfig, SettingsListItem } from "./types.js";

/**
 * Picker options that include the stored value.
 *
 * `SettingsList` cycles with `values.indexOf(currentValue)`, so a threshold the
 * list does not contain (hand-edited, or written by an older version) resolves to
 * -1 and the first keypress replaces it with the list minimum. Keeping the stored
 * value in the list makes Enter move to a neighbouring threshold instead of
 * jumping to the floor. Clamping cannot produce an unlisted value: both zones
 * keep the last value they shared, and each list already spans the other's range.
 */
function zoneValues(current: number, options: string[]): string[] {
  if (!Number.isFinite(current)) return [...options];
  const value = String(current);
  if (options.includes(value)) return [...options];
  return [...options, value].sort((a, b) => Number(a) - Number(b));
}

export function toSettingsListItems(config: SettingsConfig): SettingsListItem[] {
  const items: SettingsListItem[] = [
    {
      id: "preset",
      label: "Layout Preset",
      description:
        "Quick layout presets. Individual segments can still be toggled after applying a preset.",
      currentValue: config.preset,
      values: ["minimal", "standard", "verbose", "performance"],
    },
  ];

  for (const meta of SEGMENT_METADATA) {
    items.push({
      id: meta.id,
      label: meta.label,
      description: meta.description,
      currentValue: config.segments[meta.id] ? "true" : "false",
      values: ["true", "false"],
    });
  }

  items.push(
    {
      id: "showFullPath",
      label: "Full Working Directory Path",
      description: "Show the home-relative full path instead of only the folder name",
      currentValue: config.showFullPath ? "true" : "false",
      values: ["true", "false"],
    },
    {
      id: "footerEnabled",
      label: "Show Footer",
      description: "Install the observability footer when a session starts",
      currentValue: config.footerEnabled === false ? "false" : "true",
      values: ["true", "false"],
    },
    {
      id: "expertZone",
      label: "Expert Zone Threshold",
      description: "Context usage % at or below which the bar is green; above it turns yellow (0-100)",
      currentValue: `${config.contextZones.expert}`,
      values: zoneValues(config.contextZones.expert, ZONE_VALUE_OPTIONS.expert),
    },
    {
      id: "warningZone",
      label: "Warning Zone Threshold",
      description: "Context usage % at or below which the bar is yellow; above it turns red (0-100)",
      currentValue: `${config.contextZones.warning}`,
      values: zoneValues(config.contextZones.warning, ZONE_VALUE_OPTIONS.warning),
    },
  );

  return items;
}
