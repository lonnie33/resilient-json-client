import assert from "node:assert/strict";
import test from "node:test";
import { getJson, DeadlineError } from "../src/index.js";

const url = "https://example.test/data";

test("an overall deadline interrupts an active fetch without retrying", async () => {
  let calls = 0;
  await assert.rejects(getJson(url, {
    totalTimeoutMs: 10,
    timeoutMs: 1000,
    fetchImpl: async (_target, { signal }) => new Promise((_resolve, reject) => {
      calls++;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })
  }), error => error instanceof DeadlineError && error.totalTimeoutMs === 10);
  assert.equal(calls, 1);
});

test("the overall deadline includes retry backoff", async () => {
  let calls = 0;
  await assert.rejects(getJson(url, {
    totalTimeoutMs: 10,
    baseDelayMs: 1000,
    random: () => 0.99,
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 503 });
    }
  }), DeadlineError);
  assert.equal(calls, 1);
});

test("caller cancellation retains its reason when a deadline is configured", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped the request");
  await assert.rejects(getJson(url, {
    totalTimeoutMs: 1000,
    signal: controller.signal,
    fetchImpl: async (_target, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      queueMicrotask(() => controller.abort(reason));
    })
  }), error => error === reason);
});

test("a pre-aborted caller starts no work with an overall deadline", async () => {
  const controller = new AbortController();
  const reason = new Error("already cancelled");
  controller.abort(reason);
  await assert.rejects(getJson(url, {
    totalTimeoutMs: 1000,
    signal: controller.signal,
    fetchImpl: async () => assert.fail("No request should start")
  }), error => error === reason);
});

test("successful completion clears the deadline timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let requestSignal;
  assert.equal(await getJson(url, {
    totalTimeoutMs: 20,
    fetchImpl: async (_target, { signal }) => {
      requestSignal = signal;
      return new Response("42");
    }
  }), 42);
  t.mock.timers.tick(40);
  assert.equal(requestSignal.aborted, false);
});

test("per-attempt timeouts can still retry within the overall budget", async () => {
  let calls = 0;
  const result = await getJson(url, {
    totalTimeoutMs: 1000,
    timeoutMs: 5,
    baseDelayMs: 0,
    fetchImpl: async (_target, { signal }) => {
      calls++;
      if (calls > 1) return new Response("42");
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
  });
  assert.equal(result, 42);
  assert.equal(calls, 2);
});

test("an overall deadline covers JSON body decoding", async () => {
  await assert.rejects(getJson(url, {
    totalTimeoutMs: 10,
    timeoutMs: 1000,
    fetchImpl: async (_target, { signal }) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })
    })
  }), DeadlineError);
});

test("invalid overall deadlines fail before fetching", async () => {
  for (const totalTimeoutMs of [0, -1, 1.5, Infinity, null]) {
    await assert.rejects(getJson(url, {
      totalTimeoutMs,
      fetchImpl: async () => assert.fail("Invalid budgets must not fetch")
    }), RangeError);
  }
});
