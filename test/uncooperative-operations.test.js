import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { getJson, TimeoutError, DeadlineError, ResponseSizeError } from "../src/index.js";

const url = "https://example.test/data";
const never = () => new Promise(() => {});

test("attempt timeout rejects even when Fetch ignores abort", async () => {
  await assert.rejects(getJson(url, { maxAttempts: 1, timeoutMs: 10, fetchImpl: never }), TimeoutError);
});

test("attempt timeout rejects a body decoder that ignores abort", async () => {
  await assert.rejects(getJson(url, {
    maxAttempts: 1, timeoutMs: 10,
    fetchImpl: async () => ({ ok: true, json: never })
  }), TimeoutError);
});

test("a total deadline bounds an uncooperative retry wait and observer", async () => {
  for (const hooks of [{ sleepImpl: never }, { onRetry: never }]) {
    let calls = 0;
    await assert.rejects(getJson(url, {
      totalTimeoutMs: 10, timeoutMs: 1000,
      fetchImpl: async () => { calls++; return new Response(null, { status: 503 }); },
      ...hooks
    }), DeadlineError);
    assert.equal(calls, 1);
  }
});

test("caller abort interrupts an uncooperative wait and preserves primitive reasons", async () => {
  const controller = new AbortController();
  await assert.rejects(getJson(url, {
    signal: controller.signal,
    fetchImpl: async () => new Response(null, { status: 503 }),
    sleepImpl: () => { queueMicrotask(() => controller.abort("stopped")); return never(); }
  }), error => error === "stopped");
});

test("a late Fetch response is discarded and its body is cancelled", async () => {
  let release;
  let cancelled = false;
  const request = getJson(url, {
    maxAttempts: 1, timeoutMs: 10,
    fetchImpl: () => new Promise(resolve => { release = resolve; })
  });
  await assert.rejects(request, TimeoutError);
  release(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await setImmediate();
  assert.equal(cancelled, true);
});

test("a rejection after timeout is observed without changing the reported failure", async () => {
  let rejectLate;
  const request = getJson(url, {
    maxAttempts: 1, timeoutMs: 10,
    fetchImpl: () => new Promise((_resolve, reject) => { rejectLate = reject; })
  });
  await assert.rejects(request, TimeoutError);
  rejectLate(new Error("late adapter failure"));
  await setImmediate();
});

test("hanging unsuccessful-body cleanup remains bounded by the attempt timer", async () => {
  await assert.rejects(getJson(url, {
    maxAttempts: 1, timeoutMs: 10,
    fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers(), body: { cancel: never } })
  }), TimeoutError);
});

test("bounded streaming reads cancel the reader when the attempt expires", async () => {
  let cancelled = false;
  await assert.rejects(getJson(url, {
    maxAttempts: 1, timeoutMs: 10, maxResponseBytes: 100,
    fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true; return never(); } }))
  }), TimeoutError);
  assert.equal(cancelled, true);
});

test("size failures do not wait indefinitely for an uncooperative cancel callback", async () => {
  await assert.rejects(getJson(url, {
    maxAttempts: 1, timeoutMs: 100, maxResponseBytes: 1,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("too large")); },
      cancel: never
    }))
  }), ResponseSizeError);
});
