import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { METADATA_NOT_FOUND, createJsonRequester } from "./dependency-requests.mjs";

const options = { headers: { Accept: "application/json" }, maxBytes: 1024 };

describe("bounded metadata requests", () => {
  it("caches identical advisory queries without mixing distinct request bodies", async () => {
    /** @type {string[]} */
    const bodies = [];
    const request = createJsonRequester(async (_url, init) => {
      assert.equal(init?.method, "POST");
      bodies.push(String(init?.body));
      return Response.json({ results: [] });
    });
    const url = "https://example.test/querybatch";
    await request(url, { ...options, jsonBody: { queries: ["first"] } });
    await request(url, { ...options, jsonBody: { queries: ["first"] } });
    await request(url, { ...options, jsonBody: { queries: ["second"] } });
    assert.deepEqual(bodies, ['{"queries":["first"]}', '{"queries":["second"]}']);
    await assert.rejects(
      () => request(url, { ...options, jsonBody: "x".repeat(256 * 1024) }),
      /request size limit/u
    );
    assert.equal(bodies.length, 2);
  });

  it("distinguishes a permitted HTTP 404 from a successful JSON null", async () => {
    const request = createJsonRequester(async (url) =>
      String(url).endsWith("missing")
        ? new Response("not found", { status: 404 })
        : Response.json(null)
    );
    assert.equal(
      await request("https://example.test/missing", { ...options, allowNotFound: true }),
      METADATA_NOT_FOUND
    );
    assert.equal(await request("https://example.test/null", options), null);
    await assert.rejects(() => request("https://example.test/missing", options), /HTTP 404/u);
  });

  it("shares concurrent requests but keeps response-policy caches separate", async () => {
    let requests = 0;
    const request = createJsonRequester(async (_url, init) => {
      requests += 1;
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal instanceof AbortSignal);
      return Response.json({ value: "large enough to exceed a one-byte cap" });
    });
    const url = "https://example.test/package";
    const [first, second] = await Promise.all([request(url, options), request(url, options)]);
    assert.deepEqual(first, second);
    assert.equal(requests, 1);
    await assert.rejects(() => request(url, { ...options, maxBytes: 1 }), /response size limit/u);
    assert.equal(requests, 2);
  });

  it.each([429, 500, "network"])(
    "bounds retryable %s failures to three attempts",
    async (failure) => {
      let requests = 0;
      /** @type {number[]} */
      const delays = [];
      const request = createJsonRequester(
        async () => {
          requests += 1;
          if (failure === "network") throw new TypeError("unavailable");
          return new Response("retry", { status: Number(failure) });
        },
        async (milliseconds) => {
          delays.push(milliseconds);
        }
      );
      await assert.rejects(
        () => request("https://example.test/failure", options),
        /Remote metadata/u
      );
      assert.equal(requests, 3);
      assert.deepEqual(delays, [300, 600]);
    }
  );

  it("accepts a successful retry", async () => {
    let requests = 0;
    const request = createJsonRequester(
      async () =>
        ++requests === 1 ? new Response("busy", { status: 503 }) : Response.json({ ok: true }),
      async () => {}
    );
    assert.deepEqual(await request("https://example.test/recovered", options), { ok: true });
    assert.equal(requests, 2);
  });

  it("reports a stalled response body after three bounded attempts even with HTTP 200", async () => {
    const signals = new Set();
    const request = createJsonRequester(
      async (_url, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        signals.add(signal);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
              signal.addEventListener("abort", () => controller.error(signal.reason), {
                once: true,
              });
            },
          })
        );
      },
      async () => {}
    );
    await assert.rejects(
      () => request("https://example.test/index", { ...options, timeoutMs: 10 }),
      /response body timed out after 10 ms on attempt 3/u
    );
    assert.equal(signals.size, 3);
  });

  it("keeps timeout policies separate and never reports an earlier response for a later failure", async () => {
    let calls = 0;
    const request = createJsonRequester(
      async () => {
        calls++;
        if (calls === 1) return Response.json({ ok: true });
        if (calls === 2) return new Response("busy", { status: 503 });
        throw new TypeError("private connection detail");
      },
      async () => {}
    );
    const url = "https://example.test/index";
    await request(url, options);
    await assert.rejects(() => request(url, { ...options, timeoutMs: 60_000 }), {
      message: "Remote metadata request failed on attempt 3.",
    });
    assert.equal(calls, 4);
  });

  it.each(["json", "size", "forbidden"])(
    "does not retry a %s validation failure",
    async (failure) => {
      let requests = 0;
      const request = createJsonRequester(async () => {
        requests += 1;
        if (failure === "forbidden") return new Response("denied", { status: 403 });
        return new Response(failure === "json" ? "{" : " ".repeat(1025));
      });
      await assert.rejects(() => request("https://example.test/invalid", options));
      assert.equal(requests, 1);
    }
  );

  it("evicts a rejected request from cache so a subsequent retry can succeed", async () => {
    let calls = 0;
    const request = createJsonRequester(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("denied", { status: 403 });
      }
      return Response.json({ recovered: true });
    });
    const url = "https://example.test/evict-after-fail";
    await assert.rejects(() => request(url, options), /HTTP 403/u);
    assert.deepEqual(await request(url, options), { recovered: true });
    assert.equal(calls, 2);
  });
});
