const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_TIMER_MS = 2 ** 31 - 1;

export class HttpError extends Error {
  constructor(response, url) {
    super(`GET ${url} returned HTTP ${response.status}`);
    this.name = "HttpError";
    this.status = response.status;
    this.url = String(url);
  }
}

export class TimeoutError extends Error {
  constructor(timeoutMs) {
    super(`The request exceeded its ${timeoutMs}ms attempt timeout`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class DeadlineError extends Error {
  constructor(totalTimeoutMs) {
    super(`The operation exceeded its ${totalTimeoutMs}ms total deadline`);
    this.name = "DeadlineError";
    this.totalTimeoutMs = totalTimeoutMs;
  }
}

export class ResponseSizeError extends Error {
  constructor(maxResponseBytes) {
    super(`The response exceeded its ${maxResponseBytes} byte limit`);
    this.name = "ResponseSizeError";
    this.maxResponseBytes = maxResponseBytes;
  }
}

function discard(work) {
  try { Promise.resolve(work()).catch(() => {}); } catch { /* Cleanup must not hide the original failure. */ }
}

async function readBoundedJson(response, maxResponseBytes, signal) {
  const declared = response.headers.get("content-length");
  if (declared != null && /^\d+$/.test(declared) && Number(declared) > maxResponseBytes) {
    discard(() => response.body?.cancel());
    throw new ResponseSizeError(maxResponseBytes);
  }
  const reader = response.body?.getReader();
  if (!reader) return JSON.parse("");
  const onAbort = () => discard(() => reader.cancel());
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxResponseBytes - bytes) {
        discard(() => reader.cancel());
        throw new ResponseSizeError(maxResponseBytes);
      }
      bytes += value.byteLength;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, bytes)));
}

export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  // Avoid Date.parse interpreting malformed numeric delays as calendar dates.
  if (!/[a-z]/i.test(text)) return null;
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}

function delay(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function validateTimer(name, value, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum || value > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be an integer from ${minimum} to ${MAX_TIMER_MS}`);
  }
}

// Bound waiting even when an injected operation does not observe its signal.
function abortable(work, signal, discardLateValue) {
  signal?.throwIfAborted();
  if (!signal) return Promise.resolve().then(work);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    }).then(value => {
      cleanup();
      if (signal.aborted) {
        // A late Fetch response still owns a body that should be released.
        Promise.resolve().then(() => discardLateValue?.(value)).catch(() => {});
        reject(signal.reason);
      } else resolve(value);
    }, error => {
      cleanup();
      reject(signal.aborted ? signal.reason : error);
    });
  });
}

/** Fetch and decode a JSON response using GET only. */
export async function getJson(url, options = {}) {
  const { totalTimeoutMs, signal } = options;
  if (totalTimeoutMs === undefined) return getJsonAttempts(url, options);
  validateTimer("totalTimeoutMs", totalTimeoutMs, 1);

  const deadline = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DeadlineError(totalTimeoutMs)), totalTimeoutMs);
  try {
    return await getJsonAttempts(url, { ...options, signal: combinedSignal });
  } finally {
    clearTimeout(timer);
  }
}

async function getJsonAttempts(url, options) {
  const {
    signal,
    headers,
    timeoutMs = 5000,
    maxAttempts = 3,
    baseDelayMs = 200,
    maxDelayMs = 2000,
    maxResponseBytes,
    onRetry,
    fetchImpl = globalThis.fetch,
    sleepImpl = delay,
    random = Math.random,
    now = Date.now
  } = options;

  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol)) {
    throw new TypeError("Only HTTP and HTTPS URLs are supported");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new RangeError("maxAttempts must be an integer from 1 to 10");
  }
  validateTimer("timeoutMs", timeoutMs, 1);
  validateTimer("baseDelayMs", baseDelayMs);
  validateTimer("maxDelayMs", maxDelayMs);
  if (maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1)) {
    throw new RangeError("maxResponseBytes must be a positive safe integer");
  }
  if (baseDelayMs > maxDelayMs) throw new RangeError("baseDelayMs exceeds maxDelayMs");
  for (const [name, callback] of Object.entries({ fetchImpl, sleepImpl, random, now })) {
    if (typeof callback !== "function") throw new TypeError(`${name} must be a function`);
  }
  if (onRetry !== undefined && typeof onRetry !== "function") throw new TypeError("onRetry must be a function");
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has("accept")) requestHeaders.set("accept", "application/json");

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new TimeoutError(timeoutMs)), timeoutMs);
    let failure;
    let readingBody = false;
    let retryable = false;
    let retryAfter = null;

    try {
      const response = await abortable(() => fetchImpl(target, {
        method: "GET",
        headers: requestHeaders,
        signal: controller.signal
      }), controller.signal, response => response.body?.cancel());
      if (!response.ok) {
        retryAfter = parseRetryAfter(response.headers.get("retry-after"), now());
        // Release the unsuccessful response without buffering its body.
        try { await abortable(() => response.body?.cancel(), controller.signal); } catch { /* Preserve the HTTP error unless aborted. */ }
        throw new HttpError(response, target);
      }
      readingBody = true;
      return await abortable(() => maxResponseBytes === undefined ? response.json() : readBoundedJson(response, maxResponseBytes, controller.signal), controller.signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      failure = controller.signal.aborted ? controller.signal.reason : error;
      retryable = failure instanceof TimeoutError ||
        (failure instanceof HttpError && RETRYABLE_STATUSES.has(failure.status)) ||
        (!readingBody && failure instanceof TypeError);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (!retryable || attempt === maxAttempts) throw failure;
    let waitMs = retryAfter;
    if (waitMs == null) {
      const sample = random();
      if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
        throw new RangeError("random must return a number in [0, 1)");
      }
      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      waitMs = Math.floor(sample * ceiling);
    }
    // Never violate the server's minimum delay to fit the local wait budget.
    if (waitMs > maxDelayMs) throw failure;
    signal?.throwIfAborted();
    if (onRetry) {
      await abortable(() => onRetry(Object.freeze({ attempt, nextAttempt: attempt + 1, delayMs: waitMs, error: failure, url: String(target) })), signal);
      signal?.throwIfAborted();
    }
    await abortable(() => sleepImpl(waitMs, signal), signal);
  }
}
