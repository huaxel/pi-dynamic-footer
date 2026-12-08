import type { QuotaSnapshot } from "./quota-provider.ts";

export const QUOTA_POLL_INTERVAL_MS = 5 * 60_000;
const MAX_DELAY_MS = 30 * 60_000;
const MAX_ENTRIES = 64;

function isTransient(error: string | undefined): boolean {
  return error !== undefined && (/\bHTTP (?:408|429|5\d\d)\b/i.test(error) ||
    /^(?:timeout|unavailable|codexbar timed out\b)/i.test(error));
}

/** Session-local retry state. Never retains quota windows or writes failures to disk. */
export function createQuotaPoller(now = Date.now) {
  const failures = new Map<string, { delay: number; retryAt: number; error: string; fetchedAt: number; provider: string }>();
  const pending = new Map<string, Promise<QuotaSnapshot | null>>();
  return function poll(key: string, fetch: () => Promise<QuotaSnapshot | null>): Promise<QuotaSnapshot | null> {
    const running = pending.get(key);
    if (running) return running;
    const previous = failures.get(key);
    if (previous && now() < previous.retryAt) {
      return Promise.resolve({ provider: previous.provider, windows: [], error: previous.error, fetchedAt: previous.fetchedAt });
    }

    const result = Promise.resolve().then(fetch).then((snapshot) => {
      const error = snapshot?.error;
      failures.delete(key);
      if (snapshot && error && isTransient(error)) {
        const delay = Math.min(MAX_DELAY_MS, 2 * (previous?.delay ?? QUOTA_POLL_INTERVAL_MS));
        failures.set(key, { delay, retryAt: now() + delay, error, fetchedAt: snapshot.fetchedAt, provider: snapshot.provider });
        if (failures.size > MAX_ENTRIES) failures.delete(failures.keys().next().value!);
      }
      return snapshot;
    }).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  };
}
