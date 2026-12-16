import assert from "node:assert/strict";
import test from "node:test";
import { getJson, HttpError } from "../src/index.js";

const url = "https://example.test/data";

test("reports the actual retry failure, attempt numbers, and server-directed wait", async () => {
  let calls = 0;
  const events = [];
  const result = await getJson(url, {
    onRetry: event => { events.push(event); },
    sleepImpl: async () => {},
    fetchImpl: async () => ++calls === 1
      ? new Response(null, { status: 429, headers: { "retry-after": "1" } }) : new Response("42")
  });
  assert.equal(result, 42);
  assert.equal(events.length, 1);
  assert.equal(Object.isFrozen(events[0]), true);
  assert.deepEqual({ ...events[0], error: undefined }, { attempt: 1, nextAttempt: 2, delayMs: 1000, url, error: undefined });
  assert.equal(events[0].error instanceof HttpError, true);
  assert.equal(events[0].error.status, 429);
});

test("does not announce retries for terminal or over-budget failures", async () => {
  for (const response of [new Response(null, { status: 404 }), new Response(null, { status: 503, headers: { "retry-after": "60" } })]) {
    await assert.rejects(getJson(url, {
      onRetry: () => assert.fail("No retry will take place"),
      fetchImpl: async () => response
    }), HttpError);
  }
  await assert.rejects(getJson(url, {
    maxAttempts: 1,
    onRetry: () => assert.fail("Attempt budget exhausted"),
    fetchImpl: async () => new Response(null, { status: 503 })
  }), HttpError);
});

test("awaits observer completion before starting the retry wait", async () => {
  const order = [];
  let calls = 0;
  await getJson(url, {
    onRetry: async () => { await Promise.resolve(); order.push("observer"); },
    sleepImpl: async () => { order.push("sleep"); },
    fetchImpl: async () => { order.push("fetch"); return ++calls === 1 ? new Response(null, { status: 503 }) : new Response("42"); }
  });
  assert.deepEqual(order, ["fetch", "observer", "sleep", "fetch"]);
});

test("propagates observer failures and cancellation without starting another attempt", async () => {
  const failure = new Error("observer failed");
  await assert.rejects(getJson(url, {
    onRetry: () => { throw failure; },
    fetchImpl: async () => new Response(null, { status: 503 }),
    sleepImpl: async () => assert.fail("Observer failed")
  }), error => error === failure);
  const controller = new AbortController();
  await assert.rejects(getJson(url, {
    signal: controller.signal,
    onRetry: () => controller.abort(failure),
    fetchImpl: async () => new Response(null, { status: 503 }),
    sleepImpl: async () => assert.fail("Already cancelled")
  }), error => error === failure);
});

test("rejects an invalid observer before fetching", async () => {
  await assert.rejects(getJson(url, {
    onRetry: true,
    fetchImpl: async () => assert.fail("Invalid observer")
  }), /onRetry must be a function/);
});
