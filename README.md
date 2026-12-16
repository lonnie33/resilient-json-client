# Resilient JSON Client

[![Tests](https://github.com/lonnie33/resilient-json-client/actions/workflows/tests.yml/badge.svg)](https://github.com/lonnie33/resilient-json-client/actions/workflows/tests.yml)

A small, dependency-free JSON GET client that makes failure behavior explicit:
bounded retries, per-attempt timeouts, cancellation, and server-directed waits.

The implementation is deliberately narrow so its behavior is easy to inspect and
test. It uses standard Fetch and AbortController APIs on Node.js 22 or later.

## Run it

```sh
git clone https://github.com/lonnie33/resilient-json-client.git
cd resilient-json-client
npm test
npm run demo
```

No package installation or external service is required. The demo starts a local
HTTP service, receives two 503 responses, then succeeds on the third attempt:

```json
{
  "attempts": 3,
  "data": { "status": "ready" }
}
```

## Use the client

```js
import { getJson, HttpError, TimeoutError, DeadlineError } from "./src/index.js";

const controller = new AbortController();
const data = await getJson("https://example.com/api/items", {
  signal: controller.signal,
  maxAttempts: 3,
  timeoutMs: 5000,
  totalTimeoutMs: 8000
});
```

`getJson` returns the decoded value. An unsuccessful HTTP response produces an
`HttpError` with `status` and `url`. An attempt deadline produces a `TimeoutError`.
An optional overall budget produces a `DeadlineError` when the entire operation
runs out of time, including retry waits. Caller cancellation preserves the
caller's abort reason.

| Option | Default | Meaning |
| --- | --- | --- |
| `maxAttempts` | `3` | Total attempts, including the first; between 1 and 10 |
| `timeoutMs` | `5000` | Deadline per attempt, including reading the JSON body |
| `totalTimeoutMs` | none | Optional deadline for the entire call, including retry waits |
| `baseDelayMs` | `200` | Initial exponential backoff ceiling |
| `maxDelayMs` | `2000` | Largest permitted wait between attempts |
| `signal` | none | Cancels a request or a retry wait |
| `maxResponseBytes` | none | Optional positive byte limit while reading a successful response body |
| `onRetry` | none | Optional awaited callback before a retry wait |
| `headers` | JSON accept header | Additional request headers |

## Failure policy

- Retry transport `TypeError` failures, attempt timeouts, and HTTP 408, 429, 500,
  502, 503, and 504 responses.
- Use full jitter for exponential backoff to avoid synchronizing clients.
- Honor valid `Retry-After` seconds or HTTP dates. If the server requires a wait
  beyond `maxDelayMs`, return the HTTP error instead of retrying too early.
- Do not retry other HTTP errors, malformed successful JSON, or caller cancellation.
- Cancel unsuccessful response bodies before another attempt.

## Design boundaries

`onRetry` receives a frozen `{ attempt, nextAttempt, delayMs, error, url }`
record only after a retry is permitted by the attempt and wait budgets. It can
record diagnostics without replacing Fetch or sleep. Async observers are awaited
before backoff; a thrown or rejected observer stops the operation with that error.
It is a retry plan notification, not a guarantee of another attempt: cancellation
or a deadline may still prevent it. The client does not log automatically, and
the observer's URL can contain application query parameters.

Abort boundaries also bound waiting for injected Fetch, body-decoding, sleep,
and observer promises that ignore cancellation. Late rejections are observed,
and a late Fetch response has its body cancelled. This stops the client from
waiting; it cannot force arbitrary adapter code or external side effects to stop.
Adapters should still honor the signal to release their own resources promptly.
Retry waits and observers use caller/overall cancellation; they do not consume
the per-attempt timer, which covers Fetch, body reading, and response cleanup.

GET is the only supported method; retrying writes needs a separate idempotency
policy. `timeoutMs` applies to each attempt; `totalTimeoutMs` bounds the complete
operation. The caller's abort signal remains available for cancellation.
Redirect behavior is Fetch's default. Responses are decoded in memory. Set
`maxResponseBytes` when the service should not be allowed to buffer an unbounded
response. The client counts delivered body bytes (after Fetch decompression),
checks the actual stream even when Content-Length is absent or inaccurate, and
cancels oversized bodies with `ResponseSizeError`. Size failures are not retried.
Without this option, Fetch's normal JSON decoding remains unchanged. This is not
a streaming JSON parser; the upstream stream can allocate a chunk before the
client checks its size.

Tests cover transient failures, retry budgets, rate-limit headers, cancellation
during backoff, timeout during body decoding, malformed JSON, and a real local
HTTP service. The `fetchImpl`, `sleepImpl`, `random`, and `now` hooks support
controlled tests without changing production behavior.

## References

- [MDN: Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After)
- [Node.js: AbortController](https://nodejs.org/api/globals.html#class-abortcontroller)

MIT licensed. See [LICENSE](LICENSE).
