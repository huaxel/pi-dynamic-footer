import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectProvider,
  fetchProviderUsage,
  fetchQuota,
} from "../lib/quota-provider.ts";

test("detectProvider maps aliases and canonical names via delegation", () => {
  assert.equal(detectProvider("anthropic"), "claude");
  assert.equal(detectProvider("claude-bridge"), "claude");
  assert.equal(detectProvider("claude"), "claude");
  assert.equal(detectProvider("openai-codex"), "codex");
  assert.equal(detectProvider("codex"), "codex");
  assert.equal(detectProvider("opencode"), "opencode-go");
  assert.equal(detectProvider("opencode-go"), "opencode-go");
  assert.equal(detectProvider("cline-pass"), "cline-pass");
  assert.equal(detectProvider("clinepass"), "cline-pass");
  assert.equal(detectProvider("umans"), "umans");
  assert.equal(detectProvider("github-copilot"), "copilot");
  assert.equal(detectProvider("copilot"), "copilot");
  assert.equal(detectProvider("google-gemini-cli"), "gemini");
  assert.equal(detectProvider("gemini"), "gemini");
  assert.equal(detectProvider("kimi-coding"), "kimi");
  assert.equal(detectProvider("kimi"), "kimi");
  assert.equal(detectProvider("synthetic"), "synthetic");
  assert.equal(detectProvider("synthetic.new"), "synthetic");
  assert.equal(detectProvider("zai"), "zai");
  assert.equal(detectProvider("z.ai"), "zai");
  assert.equal(detectProvider("glm-coding-plan"), "zai");
  assert.equal(detectProvider("cursor"), "cursor");
  assert.equal(detectProvider("commandcode"), "commandcode");
  assert.equal(detectProvider("openference"), "openference");
  assert.equal(detectProvider("unknown-provider"), null);
  assert.equal(detectProvider(""), null);
});

test("detectProvider maps pi extension provider ids to the provider that meters them", () => {
  // `claude-code` and `vibe` are registered by pi extensions rather than by the
  // shared fetcher, so without this mapping neither could resolve to a bar.
  assert.equal(detectProvider("claude-code"), "claude");
  assert.equal(detectProvider("vibe"), "mistral");
  assert.equal(detectProvider("vibe-acp"), "mistral");
  assert.equal(detectProvider("Vibe"), "mistral");
});

test("fetchQuota reads the Mistral budgets for the Vibe ACP provider", async () => {
  const resetTime = new Date(Date.now() + 3600_000).toISOString();
  const mockFetch: typeof fetch = async (input, init) => {
    assert.match(String(input), /api\.mistral\.ai\/v1\/billing\/budget/);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers?.Authorization, "Bearer mistral-test-token");
    return Response.json({
      api_budget: { initial_budget: 25.5, usage_percentage: 1, currency: "EUR", reset_at: resetTime },
      vibe_budget: { initial_budget: 255, usage_percentage: 45, currency: "EUR", reset_at: resetTime },
    });
  };

  const snapshot = await fetchQuota("vibe", {
    apiKey: "mistral-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Mistral");
  assert.deepEqual(snapshot!.windows.map((window) => window.label), ["Month", "Vibe"]);
  assert.equal(snapshot!.windows[0]!.usedPercent, 1);
  assert.equal(snapshot!.windows[1]!.usedPercent, 45);
});

test("fetchQuota delegates Claude usage fetching to shared package", async () => {
  const resetTime = new Date(Date.now() + 3600_000).toISOString();
  const mockFetch: typeof fetch = async (input, init) => {
    assert.match(String(input), /api\.anthropic\.com\/api\/oauth\/usage/);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers?.Authorization, "Bearer claude-test-token");
    return Response.json({
      five_hour: { utilization: 0.45, resets_at: resetTime },
      seven_day: { utilization: 0.20, resets_at: resetTime },
      monthly: { utilization: 0.10, resets_at: resetTime },
    });
  };

  const snapshot = await fetchQuota("anthropic", {
    apiKey: "claude-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Claude");
  assert.equal(snapshot!.windows.length, 3);
  assert.equal(snapshot!.windows[0]!.label, "5h");
  assert.equal(snapshot!.windows[0]!.usedPercent, 45);
  assert.equal(snapshot!.windows[1]!.label, "Week");
  assert.equal(snapshot!.windows[1]!.usedPercent, 20);
  assert.equal(snapshot!.windows[2]!.label, "Month");
  assert.equal(snapshot!.windows[2]!.usedPercent, 10);
});

test("fetchQuota delegates Codex usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    assert.match(String(input), /chatgpt\.com\/backend-api\/wham\/usage/);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers?.Authorization, "Bearer codex-test-token");
    return Response.json({
      rate_limit: {
        primary_window: { used_percent: 55, reset_after_seconds: 3600 },
        secondary_window: { used_percent: 20, reset_after_seconds: 86400 },
      },
    });
  };

  const snapshot = await fetchQuota("openai-codex", {
    apiKey: "codex-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Codex");
  assert.equal(snapshot!.windows.length, 2);
  assert.equal(snapshot!.windows[0]!.label, "5h");
  assert.equal(snapshot!.windows[0]!.usedPercent, 55);
  assert.equal(snapshot!.windows[1]!.label, "Week");
  assert.equal(snapshot!.windows[1]!.usedPercent, 20);
});

test("fetchQuota delegates Umans usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input) => {
    assert.match(String(input), /api\.code\.umans\.ai\/v1\/usage/);
    return Response.json({
      limits: {
        requests: { limit: 1000 },
        concurrency: { limit: 10 },
      },
      usage: {
        requests_in_window: 250,
        concurrent_sessions: 2,
      },
    });
  };

  const snapshot = await fetchQuota("umans", {
    apiKey: "umans-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Umans");
  assert.equal(snapshot!.windows.length, 2);
  assert.equal(snapshot!.windows[0]!.label, "Req");
  assert.equal(snapshot!.windows[0]!.usedPercent, 25);
  assert.equal(snapshot!.windows[1]!.label, "Conc");
  assert.equal(snapshot!.windows[1]!.usedPercent, 20);
});

test("a failed fetch is not cached, so the next refresh retries", async () => {
  let attempts = 0;
  const flaky: typeof fetch = async () => {
    attempts += 1;
    if (attempts === 1) return new Response("upstream down", { status: 500 });
    return Response.json({
      limits: { requests: { limit: 1000 }, concurrency: { limit: 10 } },
      usage: { requests_in_window: 250, concurrent_sessions: 2 },
    });
  };

  const failed = await fetchQuota("umans", { apiKey: "umans-retry-token", fetchImpl: flaky });
  assert.ok(failed?.error, "the first attempt surfaces the failure");
  assert.equal(attempts, 1);

  // Caching a failure would pin a timeout or a throttled endpoint for a full
  // TTL, so the retry must reach the network again.
  const recovered = await fetchQuota("umans", { apiKey: "umans-retry-token", fetchImpl: flaky });
  assert.equal(attempts, 2, "the failure was not served from the cache");
  assert.equal(recovered?.error, undefined);
  assert.equal(recovered!.windows[0]!.usedPercent, 25);
});

test("a successful snapshot is cached unless the refresh forces it", async () => {
  let attempts = 0;
  const counting: typeof fetch = async () => {
    attempts += 1;
    return Response.json({
      limits: { requests: { limit: 1000 }, concurrency: { limit: 10 } },
      usage: { requests_in_window: 250, concurrent_sessions: 2 },
    });
  };

  await fetchQuota("umans", { apiKey: "umans-cache-token", fetchImpl: counting });
  await fetchQuota("umans", { apiKey: "umans-cache-token", fetchImpl: counting });
  assert.equal(attempts, 1, "the second read is served from the cache");

  // The periodic timer forces, so a tick never reads a snapshot written moments
  // earlier and the effective refresh interval stays 5 minutes.
  await fetchQuota("umans", { apiKey: "umans-cache-token", fetchImpl: counting, force: true });
  assert.equal(attempts, 2, "force bypasses the cache");
});

test("fetchQuota delegates Copilot usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input) => {
    assert.match(String(input), /api\.github\.com\/copilot_internal\/user/);
    return Response.json({
      quota_reset_date_utc: new Date(Date.now() + 3600_000).toISOString(),
      quota_snapshots: {
        premium_interactions: { percent_remaining: 75 },
        chat: { percent_remaining: 50, unlimited: false },
      },
    });
  };

  const snapshot = await fetchQuota("github-copilot", {
    apiKey: "copilot-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Copilot");
  assert.equal(snapshot!.windows.length, 2);
  assert.equal(snapshot!.windows[0]!.label, "Premium");
  assert.equal(snapshot!.windows[0]!.usedPercent, 25);
  assert.equal(snapshot!.windows[1]!.label, "Chat");
  assert.equal(snapshot!.windows[1]!.usedPercent, 50);
});

test("fetchQuota delegates Gemini usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input) => {
    assert.match(String(input), /cloudcode-pa\.googleapis\.com/);
    return Response.json({
      buckets: [
        { modelId: "gemini-1.5-pro", remainingFraction: 0.6, resetTime: new Date(Date.now() + 3600_000).toISOString() },
      ],
    });
  };

  const snapshot = await fetchQuota("google-gemini-cli", {
    apiKey: "gemini-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Gemini");
  assert.equal(snapshot!.windows.length, 1);
  assert.equal(snapshot!.windows[0]!.label, "Pro");
  assert.equal(Math.round(snapshot!.windows[0]!.usedPercent), 40);
});

test("fetchQuota delegates Kimi Coding usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input) => {
    assert.match(String(input), /api\.kimi\.com\/coding\/v1\/usages/);
    return Response.json({
      limits: [
        {
          window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { limit: 100, remaining: 40, resetTime: new Date(Date.now() + 3600_000).toISOString() },
        },
      ],
    });
  };

  const snapshot = await fetchQuota("kimi-coding", {
    apiKey: "kimi-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Kimi Coding");
  assert.equal(snapshot!.windows[0]!.label, "5h");
  assert.equal(snapshot!.windows[0]!.usedPercent, 60);
});

test("fetchQuota delegates Synthetic usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.synthetic.new/v2/quotas");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-test-token");
    return Response.json({ quotas: [{ label: "Weekly", used: 4, limit: 10 }] });
  };

  const snapshot = await fetchQuota("synthetic.new", {
    apiKey: "synthetic-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Synthetic");
  assert.equal(snapshot!.windows[0]!.usedPercent, 40);
});

test("fetchQuota delegates z.ai usage fetching to shared package", async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    assert.match(String(input), /^https:\/\/open\.bigmodel\.cn\/api\/monitor\/usage\/quota\/limit/);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer zai-test-token");
    return Response.json({
      success: true,
      code: 200,
      data: { limits: [{ type: "TOKENS_LIMIT", unit: 5, number: 5, percentage: 40 }] },
    });
  };

  const snapshot = await fetchQuota("glm-coding-plan", {
    apiKey: "zai-test-token",
    region: "bigmodel-cn",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "z.ai");
  assert.ok(snapshot!.windows.length > 0);
});

test("fetchQuota delegates Grok subscription usage to shared package", async () => {
  const periodEnd = new Date(Date.now() + 24 * 60 * 60_000);
  const periodStart = new Date(periodEnd.getTime() - 7 * 24 * 60 * 60_000);
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer grok-test-token");
    assert.equal(new Headers(init?.headers).get("x-xai-token-auth"), "xai-grok-cli");
    return Response.json({
      config: {
        creditUsagePercent: 37,
        currentPeriod: { start: periodStart.toISOString(), end: periodEnd.toISOString() },
      },
    });
  };

  const snapshot = await fetchQuota("supergrok", {
    apiKey: "grok-test-token",
    fetchImpl: mockFetch,
  });

  assert.ok(snapshot);
  assert.equal(snapshot!.provider, "Grok");
  assert.equal(snapshot!.windows[0]!.label, "Week");
  assert.equal(snapshot!.windows[0]!.usedPercent, 37);
});

test("fetchQuota returns null for unknown provider", async () => {
  const snapshot = await fetchQuota("non-existent-provider");
  assert.equal(snapshot, null);
});

test("fetchProviderUsage is re-exported from lib/quota-provider", async () => {
  assert.equal(typeof fetchProviderUsage, "function");
});
