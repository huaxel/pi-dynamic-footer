import assert from "node:assert/strict";
import { test } from "node:test";

import { PROVIDER_FETCHERS } from "@juanbenjumea/pi-provider-usage-fetcher";

import { codexbarProviderId } from "../lib/codexbar-quota.ts";
import {
  PROVIDER_ALIASES,
  detectProvider,
  setProviderAliasSource,
} from "../lib/quota-provider.ts";
import { mergeSettings, validateSettings, validateSettingsOverride } from "../lib/settings/domain.ts";
import {
  createMemorySettingsStorage,
  loadSettings,
  saveSettings,
} from "../lib/settings/index.ts";

test("the built-in aliases resolve to the provider that meters them", () => {
  assert.equal(detectProvider("claude-code"), "claude");
  assert.equal(detectProvider("vibe"), "mistral");
  assert.equal(detectProvider("vibe-acp"), "mistral");
  // Lookup normalizes the id the way pi may report it.
  assert.equal(detectProvider("CLAUDE-CODE"), "claude");
  assert.equal(detectProvider("  Vibe  "), "mistral");
});

/* ───── Contract: an alias must be able to name a meter ───── */

test("every built-in alias target is a provider the footer can meter", () => {
  for (const [from, to] of Object.entries(PROVIDER_ALIASES)) {
    const meterable = PROVIDER_FETCHERS[to] !== undefined || codexbarProviderId(to) !== null;
    assert.ok(meterable, `${from} -> ${to} names no fetcher and no CodexBar provider`);
  }
});

test("no built-in alias shadows a provider the shared fetcher already reads", () => {
  // An alias whose key the fetcher already resolves would be dead weight, and
  // one that redirects a working provider would silently change its meter.
  for (const from of Object.keys(PROVIDER_ALIASES)) {
    assert.equal(
      PROVIDER_FETCHERS[from],
      undefined,
      `${from} is already a shared-fetcher provider and needs no alias`,
    );
  }
});

/* ───── Settings source ───── */

test("settings aliases extend the built-in table", () => {
  try {
    setProviderAliasSource(() => ({ "my-claude": "claude" }));
    assert.equal(detectProvider("my-claude"), "claude");
    // The built-in table keeps working alongside the configured one.
    assert.equal(detectProvider("claude-code"), "claude");
    assert.equal(detectProvider("unknown-provider"), null);
  } finally {
    setProviderAliasSource(undefined);
  }
});

test("a settings alias wins over a built-in one", () => {
  // The escape hatch for our own guess being wrong for this account.
  try {
    setProviderAliasSource(() => ({ vibe: "grok" }));
    assert.equal(detectProvider("vibe"), "grok");
    assert.equal(detectProvider("vibe-acp"), "mistral");
  } finally {
    setProviderAliasSource(undefined);
  }
});

test("removing a global settings alias in a project restores the built-in lookup", () => {
  const global = validateSettings({ providerAliases: { vibe: "codex" } });
  const project = mergeSettings(global, validateSettingsOverride({ providerAliases: { vibe: null } }));
  try {
    setProviderAliasSource(() => global.providerAliases);
    assert.equal(detectProvider("vibe"), "codex");
    setProviderAliasSource(() => project.providerAliases);
    assert.equal(detectProvider("vibe"), "mistral");
  } finally {
    setProviderAliasSource(undefined);
  }
});

test("without a settings source only the built-in aliases apply", () => {
  setProviderAliasSource(undefined);
  assert.equal(detectProvider("my-claude"), null);
  assert.equal(detectProvider("vibe"), "mistral");
});

/* ───── Validation ───── */

test("provider aliases are normalized and junk entries dropped", () => {
  const settings = validateSettings({
    providerAliases: {
      " My-Claude ": "Claude",
      beta: "  mistral  ",
      "": "claude",
      gamma: "   ",
      delta: 42,
      same: "same",
    },
  });
  assert.deepEqual(settings.providerAliases, { "my-claude": "claude", beta: "mistral" });
});

test("a non-object providerAliases degrades to an empty map", () => {
  assert.deepEqual(validateSettings({ providerAliases: [] }).providerAliases, {});
  assert.deepEqual(validateSettings({ providerAliases: "claude" }).providerAliases, {});
  assert.deepEqual(validateSettings({}).providerAliases, {});
  assert.deepEqual(validateSettings(undefined).providerAliases, {});
});

test("aliases survive a settings round-trip through storage", async () => {
  const storage = createMemorySettingsStorage();
  await saveSettings(validateSettings({ providerAliases: { "My-Thing": "mistral" } }), storage);
  const loaded = await loadSettings(storage);
  assert.deepEqual(loaded.providerAliases, { "my-thing": "mistral" });
});
