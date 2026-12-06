/**
 * Session-only overrides that come from the environment.
 *
 * These are deliberately *not* folded into the loaded config. The config is what
 * a save writes, so an env var merged into it would end up in someone's settings
 * file the first time they toggle anything — and a session override that
 * persists is not an override any more. Rendering asks for the effective value
 * instead; the saved setting stays whatever the files say.
 */

import type { SettingsConfig } from "./types.js";

export interface EnvOverrides {
  /** `PI_OBS_SHOW_FULL_PATH=1` — force full paths for this session. */
  showFullPath: boolean;
}

/** The only values that mean "on": an unset or unrecognised value is off. */
const TRUTHY = new Set(["1", "true"]);

export function envOverrides(
  env: Record<string, string | undefined> = process.env,
): EnvOverrides {
  const raw = env.PI_OBS_SHOW_FULL_PATH?.trim().toLowerCase();
  return { showFullPath: raw !== undefined && TRUTHY.has(raw) };
}

/** What the footer renders: the saved setting, unless this session pins it. */
export function effectiveShowFullPath(
  config: Pick<SettingsConfig, "showFullPath">,
  overrides: EnvOverrides,
): boolean {
  return overrides.showFullPath || config.showFullPath === true;
}
