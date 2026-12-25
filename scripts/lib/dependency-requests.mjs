import { MonitorError, readBoundedResponse } from "./dependency-currency.mjs";

export const METADATA_NOT_FOUND = Symbol("HTTP 404");

/** @param {number} milliseconds */
function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

/** @param {typeof fetch} fetchMetadata @param {(milliseconds: number) => Promise<void>} delay @param {(text:string)=>unknown} parse */
export function createJsonRequester(fetchMetadata = fetch, delay = sleep, parse = JSON.parse) {
  /** @type {Map<string, Promise<unknown>>} */
  const responseCache = new Map();

  /** @param {string} url @param {{ headers: Record<string, string>, maxBytes: number, timeoutMs?: number, allowNotFound?: boolean, jsonBody?: unknown }} options @returns {Promise<unknown>} */
  return async function requestJson(
    url,
    { headers, maxBytes, timeoutMs = 20_000, allowNotFound = false, jsonBody }
  ) {
    const body = jsonBody === undefined ? undefined : JSON.stringify(jsonBody);
    if (body !== undefined && Buffer.byteLength(body, "utf8") > 256 * 1024) {
      throw new MonitorError("Remote metadata query exceeded the request size limit.");
    }
    const cacheKey = JSON.stringify([headers, url, maxBytes, timeoutMs, allowNotFound, body]);
    if (responseCache.has(cacheKey)) return await responseCache.get(cacheKey);

    const request = (async () => {
      try {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const signal = AbortSignal.timeout(timeoutMs);
          let phase = "request";
          try {
            const response = await fetchMetadata(url, {
              headers,
              ...(body === undefined ? {} : { method: "POST", body }),
              redirect: "error",
              signal,
            });
            if (allowNotFound && response.status === 404) return METADATA_NOT_FOUND;
            if (!response.ok) {
              if ((response.status === 429 || response.status >= 500) && attempt < 3) {
                await delay(attempt * 300);
                continue;
              }
              throw new MonitorError(`Remote metadata request returned HTTP ${response.status}.`);
            }
            phase = "response body";
            const text = await readBoundedResponse(response, maxBytes);
            try {
              return parse(text);
            } catch {
              throw new MonitorError("Remote metadata was not valid JSON.");
            }
          } catch (error) {
            if (error instanceof MonitorError) throw error;
            if (attempt === 3) {
              const reason = signal.aborted ? `timed out after ${timeoutMs} ms` : "failed";
              throw new MonitorError(`Remote metadata ${phase} ${reason} on attempt ${attempt}.`);
            }
            await delay(attempt * 300);
          }
        }
      } catch (error) {
        responseCache.delete(cacheKey);
        throw error;
      }
    })();
    responseCache.set(cacheKey, request);
    return await request;
  };
}
