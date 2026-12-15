import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { getJson, HttpError, TimeoutError, parseRetryAfter } from "../src/index.js";

const url = "https://example.test/data";
const json = data => new Response(JSON.stringify(data), {
  headers: { "content-type": "application/json" }
});

test("returns decoded JSON and preserves caller headers", async () => {
  const data = await getJson(url, {
    headers: { "X-Request-ID": "example" },
    fetchImpl: async (target, options) => {
      assert.equal(String(target), url);
      assert.equal(options.method, "GET");
      assert.equal(options.headers.get("accept"), "application/json");
      assert.equal(options.headers.get("x-request-id"), "example");
      return json({ ok: true });
    }
  });
  assert.deepEqual(data, { ok: true });
});

test("retries transient responses with bounded exponential jitter", async () => {
  let calls = 0;
  const waits = [];
  const result = await getJson(url, {
    baseDelayMs: 100,
    random: () => 0.5,
    sleepImpl: async ms => waits.push(ms),
    fetchImpl: async () => ++calls < 3 ? new Response("busy", { status: 503 }) : json(42)
  });
  assert.equal(result, 42);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [50, 100]);
});

test("honors Retry-After and stops when the requested delay exceeds the budget", async () => {
  const waits = [];
  let calls = 0;
  await getJson(url, {
    sleepImpl: async ms => waits.push(ms),
    fetchImpl: async () => ++calls === 1
      ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
      : json("ready")
  });
  assert.deepEqual(waits, [1000]);

  calls = 0;
  await assert.rejects(getJson(url, {
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 503, headers: { "Retry-After": "60" } });
    },
    sleepImpl: async () => assert.fail("Must not retry early")
  }), error => error instanceof HttpError && error.status === 503);
  assert.equal(calls, 1);
});

test("does not retry 404 responses or malformed successful JSON", async () => {
  let calls = 0;
  await assert.rejects(getJson(url, {
    fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); }
  }), error => error instanceof HttpError && error.status === 404);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(getJson(url, {
    fetchImpl: async () => { calls++; return new Response("{broken"); }
  }), SyntaxError);
  assert.equal(calls, 1);
});

test("caps network retries at the requested number of attempts", async () => {
  let calls = 0;
  const failure = new TypeError("connection reset");
  await assert.rejects(getJson(url, {
    maxAttempts: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => { calls++; throw failure; }
  }), error => error === failure);
  assert.equal(calls, 2);
});

test("attempt timeout also aborts JSON body reading", async () => {
  await assert.rejects(getJson(url, {
    maxAttempts: 1,
    timeoutMs: 10,
    fetchImpl: async (_target, { signal }) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })
    })
  }), TimeoutError);
});

test("preserves caller cancellation and never starts a pre-aborted request", async () => {
  const controller = new AbortController();
  const reason = new Error("navigation changed");
  controller.abort(reason);
  await assert.rejects(getJson(url, {
    signal: controller.signal,
    fetchImpl: async () => assert.fail("An aborted call must not fetch")
  }), error => error === reason);
});

test("cancellation interrupts retry backoff without another request", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(getJson(url, {
    signal: controller.signal,
    random: () => 0.99,
    fetchImpl: async () => {
      calls++;
      setTimeout(() => controller.abort(new Error("cancelled")), 10);
      return new Response(null, { status: 503 });
    }
  }), /cancelled/);
  assert.equal(calls, 1);
});

test("cancellation interrupts an active fetch with the original caller reason", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped the request");
  let calls = 0;
  await assert.rejects(getJson(url, {
    signal: controller.signal,
    fetchImpl: async (_target, { signal }) => new Promise((_resolve, reject) => {
      calls++;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      queueMicrotask(() => controller.abort(reason));
    })
  }), error => error === reason);
  assert.equal(calls, 1);
});

test("a body decoding TypeError is not mistaken for a transport failure", async () => {
  let calls = 0;
  const failure = new TypeError("body already consumed");
  await assert.rejects(getJson(url, {
    fetchImpl: async () => {
      calls++;
      return { ok: true, json: async () => { throw failure; } };
    }
  }), error => error === failure);
  assert.equal(calls, 1);
});

test("parses both Retry-After forms and rejects malformed numeric delays", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(parseRetryAfter("2", now), 2000);
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:03 GMT", now), 3000);
  assert.equal(parseRetryAfter("Wed, 31 Dec 2025 23:59:59 GMT", now), 0);
  assert.equal(parseRetryAfter("1.5", now), null);
  assert.equal(parseRetryAfter("-2", now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test("rejects invalid URLs and retry settings before contacting a service", async () => {
  const fetchImpl = async () => assert.fail("Invalid options must not fetch");
  await assert.rejects(getJson("file:///local", { fetchImpl }), TypeError);
  await assert.rejects(getJson(url, { maxAttempts: 0, fetchImpl }), RangeError);
  await assert.rejects(getJson(url, { timeoutMs: 0, fetchImpl }), RangeError);
  await assert.rejects(getJson(url, { baseDelayMs: 3, maxDelayMs: 2, fetchImpl }), RangeError);
});

test("recovers against a real local HTTP service", async t => {
  let calls = 0;
  const server = createServer((_request, response) => {
    calls++;
    response.writeHead(calls < 3 ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(calls < 3 ? { error: "busy" } : { recovered: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const result = await getJson(`http://127.0.0.1:${server.address().port}/status`, {
    baseDelayMs: 1
  });
  assert.deepEqual(result, { recovered: true });
  assert.equal(calls, 3);
});
