import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatRanking,
  matchModels,
  modelKey,
  parseSwitchArgs,
  rankModels,
  type ProviderBudget,
  type SwitchModel,
} from "../lib/model-switch.ts";

function model(provider: string, id: string, cost: [number, number] = [1, 1]): SwitchModel {
  return { provider, id, cost: { input: cost[0], output: cost[1] } };
}

/* ───── Matching ───── */

test("a query matches anywhere in provider/id, case-insensitively", () => {
  const models = [model("claude", "claude-sonnet-4-5"), model("codex", "gpt-6")];
  assert.deepEqual(matchModels(models, "SONNET").map(modelKey), ["claude/claude-sonnet-4-5"]);
  assert.deepEqual(matchModels(models, "codex/gpt").map(modelKey), ["codex/gpt-6"]);
  assert.equal(matchModels(models, "  ").length, 2);
  assert.deepEqual(matchModels(models, "nothing-matches"), []);
});

test("excluded providers are dropped by pi provider id", () => {
  const models = [model("claude", "sonnet"), model("codex", "gpt-6"), model("claude", "opus")];
  assert.deepEqual(matchModels(models, "", ["claude"]).map(modelKey), ["codex/gpt-6"]);
  assert.deepEqual(matchModels(models, "", [" CLINEPASS "]).length, 3);
});

/* ───── Ranking ───── */

test("the model with the most headroom wins", () => {
  const budgets: Record<string, ProviderBudget> = {
    claude: { usedPercent: 80 },
    codex: { usedPercent: 20 },
  };
  const ranking = rankModels([model("claude", "sonnet"), model("codex", "gpt-6")], budgets);
  assert.deepEqual(ranking.ranked.map((s) => modelKey(s.model)), ["codex/gpt-6", "claude/sonnet"]);
  assert.equal(ranking.ranked[0]?.remaining, 80);
});

test("models of one provider tie on budget and are broken by cost, then id", () => {
  const budgets = { claude: { usedPercent: 50 } };
  const ranking = rankModels(
    [
      model("claude", "expensive", [15, 75]),
      model("claude", "cheap", [1, 5]),
      model("claude", "also-cheap", [1, 5]),
    ],
    budgets,
  );
  assert.deepEqual(
    ranking.ranked.map((s) => modelKey(s.model)),
    ["claude/also-cheap", "claude/cheap", "claude/expensive"],
  );
  assert.equal(ranking.ranked[2]?.costPerMTok, 90);
});

test("a model with no published cost does not outrank a known cheap one", () => {
  const budgets = { claude: { usedPercent: 50 } };
  const ranking = rankModels(
    [
      { provider: "claude", id: "unknown-cost" },
      model("claude", "cheap", [1, 5]),
      { provider: "claude", id: "half-cost", cost: { input: 2 } },
    ],
    budgets,
  );
  assert.deepEqual(
    ranking.ranked.map((s) => modelKey(s.model)),
    ["claude/cheap", "claude/half-cost", "claude/unknown-cost"],
  );
  assert.equal(ranking.ranked[2]?.costPerMTok, Number.POSITIVE_INFINITY);
});

test("a provider with no reading is reported, never guessed at", () => {
  const ranking = rankModels(
    [model("claude", "sonnet"), model("mystery", "one")],
    { claude: { usedPercent: 10 } },
  );
  assert.deepEqual(ranking.ranked.map((s) => modelKey(s.model)), ["claude/sonnet"]);
  assert.deepEqual(ranking.unmetered.map(modelKey), ["mystery/one"]);
});

test("a failed reading excludes the provider and keeps its reason", () => {
  const ranking = rankModels(
    [model("claude", "sonnet"), model("codex", "gpt-6"), model("codex", "gpt-6-mini")],
    { claude: { usedPercent: 10 }, codex: { error: "HTTP 401" } },
  );
  assert.deepEqual(ranking.ranked.map((s) => modelKey(s.model)), ["claude/sonnet"]);
  // One reason per provider, not one per model.
  assert.deepEqual(ranking.failed, [{ provider: "codex", error: "HTTP 401" }]);
});

test("out-of-range percentages are clamped instead of inverting the order", () => {
  const ranking = rankModels(
    [model("a", "x"), model("b", "y")],
    { a: { usedPercent: -20 }, b: { usedPercent: 140 } },
  );
  assert.equal(ranking.ranked[0]?.remaining, 100);
  assert.equal(ranking.ranked[1]?.remaining, 0);
});

/* ───── Preview ───── */

test("the preview names the winner first and counts what it left out", () => {
  const budgets: Record<string, ProviderBudget> = {};
  const models: SwitchModel[] = [];
  for (const provider of ["a", "b", "c"]) {
    budgets[provider] = { usedPercent: provider === "b" ? 5 : 50 };
    models.push(model(provider, "m"));
  }
  models.push(model("unmetered-provider", "n"));
  // A provider is only reported as failed when it had a candidate at all.
  models.push(model("codex", "gpt-6"));
  budgets.codex = { error: "no-auth" };

  const lines = formatRanking(rankModels(models, budgets), 2);
  assert.equal(lines[0], "1. b/m — 95% left");
  assert.equal(lines[1], "2. a/m — 50% left");
  assert.match(lines[2] ?? "", /^… 1 more$/);
  assert.match(lines.join("\n"), /Skipped \(no reading\): codex \(no-auth\)/);
  assert.match(lines.join("\n"), /No meter: unmetered-provider/);
});

/* ───── Arguments ───── */

test("switch arguments separate flags from the query", () => {
  assert.deepEqual(parseSwitchArgs(undefined), { query: "", dryRun: false, excludeProviders: [] });
  assert.deepEqual(parseSwitchArgs("  sonnet --dry-run --exclude=codex --exclude=cline-pass "), {
    query: "sonnet",
    dryRun: true,
    excludeProviders: ["codex", "cline-pass"],
  });
  // An unknown flag stays in the query: a typo narrows to nothing and is visible.
  assert.deepEqual(parseSwitchArgs("sonnet --dryrun"), {
    query: "sonnet --dryrun",
    dryRun: false,
    excludeProviders: [],
  });
});
