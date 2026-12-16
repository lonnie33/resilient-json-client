import assert from "node:assert/strict";
import test from "node:test";
import { getJson, ResponseSizeError } from "../src/index.js";

const url = "https://example.test/data";

test("accepts exactly the byte budget and decodes UTF-8 across chunks", async () => {
  const bytes = new TextEncoder().encode('"é"');
  const result = await getJson(url, {
    maxResponseBytes: bytes.length,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      }
    }))
  });
  assert.equal(result, "é");
});

test("rejects streaming overflow without trusting Content-Length and cancels the body", async () => {
  for (const contentLength of [undefined, "1"]) {
    let cancelled = false;
    let calls = 0;
    await assert.rejects(getJson(url, {
      maxResponseBytes: 3,
      fetchImpl: async () => {
        calls++;
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('"large"')); },
          cancel() { cancelled = true; }
        }), { headers: contentLength ? { "content-length": contentLength } : {} });
      }
    }), error => error instanceof ResponseSizeError && error.maxResponseBytes === 3);
    assert.equal(cancelled, true);
    assert.equal(calls, 1);
  }
});

test("rejects an oversized declared body before reading it", async () => {
  let cancelled = false;
  await assert.rejects(getJson(url, {
    maxResponseBytes: 5,
    fetchImpl: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; }
    }), { headers: { "content-length": "100" } })
  }), ResponseSizeError);
  assert.equal(cancelled, true);
});

test("retains JSON parsing errors without retrying within the size budget", async () => {
  let calls = 0;
  await assert.rejects(getJson(url, {
    maxResponseBytes: 20,
    fetchImpl: async () => { calls++; return new Response("{broken"); }
  }), SyntaxError);
  assert.equal(calls, 1);
});

test("validates response budgets before fetching", async () => {
  for (const maxResponseBytes of [0, -1, 1.5, Infinity, null]) {
    await assert.rejects(getJson(url, {
      maxResponseBytes,
      fetchImpl: async () => assert.fail("Invalid size budget must not fetch")
    }), RangeError);
  }
});

test("handles the UTF-8 BOM consistently with Response.json", async () => {
  assert.equal(await getJson(url, {
    maxResponseBytes: 20,
    fetchImpl: async () => new Response(Uint8Array.from([239, 187, 191, 52, 50]))
  }), 42);
});
