export type {
  SegmentKey,
  FooterSettings,
  FooterInput,
  SegmentRenderer,
  LayoutAssembler,
} from "./types.js";
export type { QuotaSnapshot } from "../quota-provider.ts";

export {
  fmtDuration,
  fmtTokens,
  shortenPath,
  thinkingColor,
  contextUsageColor,
  rainbowText,
} from "./format.js";

export { builtinRenderers } from "./segments.js";
export { defaultAssembler } from "./layout.js";

import { builtinRenderers } from "./segments.js";
import { defaultAssembler } from "./layout.js";
import type { FooterInput } from "./types.js";

export function renderFooter(input: FooterInput, width: number): string[] {
  const segments: Record<string, string> = {};
  for (const [key, renderer] of Object.entries(builtinRenderers)) {
    if (input.settings.segments[key as keyof FooterInput["settings"]["segments"]]) {
      try {
        segments[key] = renderer(input);
      } catch {
        // One broken segment must not take the whole footer down.
        segments[key] = "";
      }
    } else {
      segments[key] = "";
    }
  }
  return defaultAssembler(segments, width, input.theme);
}
