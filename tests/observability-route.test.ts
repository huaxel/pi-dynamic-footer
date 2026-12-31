import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveActiveRoute } from "../observability.ts";

test("resolveActiveRoute follows the physical provider for a virtual model", () => {
  const ctx = {
    model: { id: "deepseek-v4.1-flash", provider: "blended", api: "pi-virtual" },
    sessionManager: {
      getBranch: () => [
        {
          type: "message",
          message: { role: "assistant", provider: "fireworks", model: "deepseek-v4p1-flash-1214-flex", stopReason: "stop" },
        },
      ],
    },
  } as unknown as Pick<ExtensionContext, "model" | "sessionManager">;
  assert.deepEqual(resolveActiveRoute(ctx), { provider: "fireworks", model: "deepseek-v4.1-flash" });
});

test("resolveActiveRoute uses the selected provider for a physical model", () => {
  const ctx = {
    model: { id: "deepseek-v4.1-flash", provider: "opencode-go", api: "openai-completions" },
    sessionManager: { getBranch: () => [] },
  } as unknown as Pick<ExtensionContext, "model" | "sessionManager">;
  assert.deepEqual(resolveActiveRoute(ctx), { provider: "opencode-go", model: "deepseek-v4.1-flash" });
});
