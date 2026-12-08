import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaPoller, QUOTA_POLL_INTERVAL_MS as INTERVAL } from "../lib/quota-poll.ts";

const success = { provider: "Claude", windows: [], fetchedAt: 0 };

test("transient errors back off exponentially, cap at 30 minutes, and reset on success", async () => {
  let time = 0;
  let runs = 0;
  const poll = createQuotaPoller(() => time);
  const fail = async () => ({ ...success, fetchedAt: ++runs, error: "HTTP 429" });
  for (const delay of [2 * INTERVAL, 4 * INTERVAL, 6 * INTERVAL, 6 * INTERVAL]) {
    const result = await poll("claude", fail);
    time += delay - 1;
    assert.deepEqual(await poll("claude", fail), result);
    time++;
  }
  assert.equal(runs, 4);
  await poll("claude", async () => success);
  await poll("claude", fail);
  time += 2 * INTERVAL;
  await poll("claude", fail);
  assert.equal(runs, 6);
});

test("quota cooldowns are independent and do not throttle permanent failures", async () => {
  const poll = createQuotaPoller(() => 0);
  await poll("claude", async () => ({ ...success, error: "timeout" }));
  assert.equal(await poll("unrelated", async () => success), success);
  await poll("codex", async () => ({ ...success, error: "HTTP 401" }));
  assert.equal(await poll("codex", async () => success), success);
});

test("overlapping refreshes share a request", async () => {
  const poll = createQuotaPoller();
  const pending = poll("claude", async () => success);
  assert.equal(poll("claude", async () => null), pending);
  assert.equal(await pending, success);
  assert.equal(await poll("claude", async () => null), null);
});
