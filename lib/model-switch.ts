/**
 * Budget-aware model switching.
 *
 * The footer already knows how much of each allowance is left; this turns that
 * into a choice: among the models matching a query, pick the one whose provider
 * has the most headroom. Everything here is pure so the ranking can be tested
 * without a bridge, a registry, or a network call — the command handler resolves
 * models and budgets and hands them in.
 *
 * Deliberate limits:
 *
 * - Ranking is per provider, because that is where the allowance lives: two
 *   models of one provider have the same remaining budget, so the cheaper of the
 *   two wins. Only candidates whose provider has a reading are eligible; an
 *   unmetered provider is a coin flip, not a ranking.
 * - Nothing approximates a meter. Unlike mapping every unknown provider onto the
 *   nearest CodexBar id, a provider with no reading is reported as excluded
 *   rather than guessed at.
 */

export interface SwitchModel {
  provider: string;
  id: string;
  /** Cost per million tokens; used to break ties between models of one provider. */
  cost?: { input?: number; output?: number };
  contextWindow?: number;
}

/** What the footer learned about one provider's allowance. */
export interface ProviderBudget {
  /** Highest used percentage across that provider's windows. */
  usedPercent?: number;
  /** Why the reading failed, when it did. */
  error?: string;
}

export interface ScoredModel {
  model: SwitchModel;
  usedPercent: number;
  remaining: number;
  /**
   * Input plus output cost per million tokens, or Infinity when the model
   * publishes none: an unpublished cost must not outrank a known cheap model.
   */
  costPerMTok: number;
}

export interface Ranking {
  /** Eligible candidates, best first: most headroom, then cheapest, then stable id order. */
  ranked: ScoredModel[];
  /** Candidates whose provider has no reading at all. */
  unmetered: SwitchModel[];
  /** Providers whose reading failed, with the reason. */
  failed: Array<{ provider: string; error: string }>;
}

function publishedCost(model: SwitchModel): number {
  const input = model.cost?.input;
  const output = model.cost?.output;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return Number.POSITIVE_INFINITY;
  return (input as number) + (output as number);
}

/** Stable identity used for matching and for deterministic ordering. */
export function modelKey(model: Pick<SwitchModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Candidates matching a query.
 *
 * A plain case-insensitive substring over `provider/id`, so `sonnet`, `claude`,
 * and `claude/sonnet-4-5` all work. Excluded providers are dropped by their pi
 * provider id, which is what the caller writes on the command line.
 */
export function matchModels(
  models: readonly SwitchModel[],
  query: string,
  excludeProviders: readonly string[] = [],
): SwitchModel[] {
  const needle = (typeof query === "string" ? query : "").trim().toLowerCase();
  const excluded = new Set(
    excludeProviders
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  return models.filter((model) => {
    if (excluded.has(model.provider.toLowerCase())) return false;
    if (!needle) return true;
    return modelKey(model).toLowerCase().includes(needle);
  });
}

/**
 * Score and order the candidates.
 *
 * Order is: most remaining budget, then cheapest, then `provider/id`. The id
 * tie-break is not cosmetic — without it two equally cheap models would rank
 * differently between runs and `--dry-run` would not match what a real switch
 * picks.
 */
export function rankModels(
  models: readonly SwitchModel[],
  budgets: Readonly<Record<string, ProviderBudget>>,
): Ranking {
  const ranked: ScoredModel[] = [];
  const unmetered: SwitchModel[] = [];
  const failed = new Map<string, string>();

  for (const model of models) {
    const budget = Object.hasOwn(budgets, model.provider) ? budgets[model.provider] : undefined;
    if (budget?.error) {
      if (!failed.has(model.provider)) failed.set(model.provider, budget.error);
      continue;
    }
    if (typeof budget?.usedPercent !== "number" || !Number.isFinite(budget.usedPercent)) {
      unmetered.push(model);
      continue;
    }
    const usedPercent = Math.max(0, Math.min(100, budget.usedPercent));
    ranked.push({
      model,
      usedPercent,
      remaining: 100 - usedPercent,
      costPerMTok: publishedCost(model),
    });
  }

  ranked.sort((a, b) => {
    if (a.remaining !== b.remaining) return b.remaining - a.remaining;
    if (a.costPerMTok !== b.costPerMTok) return a.costPerMTok - b.costPerMTok;
    return modelKey(a.model).localeCompare(modelKey(b.model));
  });

  return {
    ranked,
    unmetered,
    failed: [...failed].map(([provider, error]) => ({ provider, error })).sort((a, b) =>
      a.provider.localeCompare(b.provider)
    ),
  };
}

/** `72% left` — the reading a person acts on, rounded to whole percent. */
export function formatRemaining(scored: ScoredModel): string {
  return `${Math.round(scored.remaining)}% left`;
}

/**
 * The preview a `--dry-run` prints, and the list a failed switch falls back to.
 *
 * Capped so a wide query does not fill the notification area; the count of what
 * was left out is stated rather than hidden.
 */
export function formatRanking(ranking: Ranking, limit = 8): string[] {
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const lines = ranking.ranked
    .slice(0, safeLimit)
    .map((scored, index) => `${index + 1}. ${modelKey(scored.model)} — ${formatRemaining(scored)}`);
  if (ranking.ranked.length > safeLimit) {
    lines.push(`… ${ranking.ranked.length - safeLimit} more`);
  }
  if (ranking.failed.length > 0) {
    lines.push(
      `Skipped (no reading): ${ranking.failed.map((f) => `${f.provider} (${f.error})`).join(", ")}`,
    );
  }
  if (ranking.unmetered.length > 0) {
    const providers = [...new Set(ranking.unmetered.map((model) => model.provider))];
    lines.push(`No meter: ${providers.join(", ")}`);
  }
  return lines;
}

export interface SwitchArgs {
  query: string;
  dryRun: boolean;
  excludeProviders: string[];
}

/**
 * Parse `/footer switch [query] [--dry-run] [--exclude=provider]`.
 *
 * Repeated `--exclude` flags accumulate, as in the reference implementation, and
 * an unknown flag is left in the query rather than dropped: a typo should narrow
 * the search to nothing and be visible, not silently widen it.
 */
export function parseSwitchArgs(raw: string | undefined): SwitchArgs {
  const query: string[] = [];
  const excludeProviders: string[] = [];
  let dryRun = false;

  const text = typeof raw === "string" ? raw : "";
  for (const token of text.trim().split(/\s+/).filter(Boolean)) {
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token.startsWith("--exclude=")) {
      const provider = token.slice("--exclude=".length).trim();
      if (provider) excludeProviders.push(provider);
      continue;
    }
    query.push(token);
  }

  return { query: query.join(" "), dryRun, excludeProviders };
}
