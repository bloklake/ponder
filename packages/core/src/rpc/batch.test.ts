import { RpcRequestError } from "viem";
import { afterEach, expect, test, vi } from "vitest";
import {
  createBatcher,
  MAX_BATCH_SERVER_ERRORS,
  MAX_BATCH_SIZE,
} from "./batch.js";
import { isPrivateHost } from "./index.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const call = (i: number) => ({
  method: "eth_call",
  params: [{ to: "0x01", data: `0x${i.toString(16)}` }, "0x1"],
});

/**
 * An endpoint answering every call of a batch with its data; `calls()` counts its requests.
 *
 * Note: The spy's own call count is not used: under bun it includes calls of earlier tests.
 */
const batchEndpoint = () => {
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init!.body));
    return new Response(
      JSON.stringify(
        body.map((b: any) =>
          b.params?.[0]?.data === "0xbad"
            ? {
                jsonrpc: "2.0",
                id: b.id,
                error: { code: 3, message: "reverted" },
              }
            : {
                jsonrpc: "2.0",
                id: b.id,
                result: b.params?.[0]?.data ?? "0x1",
              },
        ),
      ),
    );
  });
  return { calls: () => calls };
};

test("batcher merges requests of the same turn into batches", async () => {
  const fetch = batchEndpoint();
  const send = vi.fn();
  const batcher = createBatcher({ url: "http://node", timeout: 1_000, send });

  const n = MAX_BATCH_SIZE + 5;
  const results = await Promise.all(
    Array.from({ length: n }, (_, i) => batcher.request(call(i))),
  );
  expect(results).toEqual(
    Array.from({ length: n }, (_, i) => `0x${i.toString(16)}`),
  );
  expect(fetch.calls()).toBe(2);
  expect(send).not.toHaveBeenCalled();
});

test("batcher rejects only the call that failed", async () => {
  batchEndpoint();
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send: vi.fn(),
  });
  const [ok, bad] = await Promise.allSettled([
    batcher.request(call(1)),
    batcher.request({ method: "eth_call", params: [{ data: "0xbad" }, "0x1"] }),
  ]);
  expect(ok).toEqual({ status: "fulfilled", value: "0x1" });
  expect(bad.status).toBe("rejected");
  expect((bad as PromiseRejectedResult).reason).toBeInstanceOf(RpcRequestError);
});

test("batcher falls back to single requests when batches are refused", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    return new Response(
      JSON.stringify(
        body.map((b: any) => ({
          jsonrpc: "2.0",
          id: b.id,
          error: {
            code: 31,
            message: "Batch of more than 3 requests are not allowed",
          },
        })),
      ),
    );
  });
  const send = vi.fn(async (body: any) => body.params[0].data);
  const onSupport = vi.fn();
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send,
    onSupport,
  });

  const results = await Promise.all(
    [1, 2, 3].map((i) => batcher.request(call(i))),
  );
  expect(results).toEqual(["0x1", "0x2", "0x3"]);
  expect(send).toHaveBeenCalledTimes(3);
  expect(onSupport).toHaveBeenCalledWith(false);

  // Later requests go out singly without trying a batch.
  await batcher.request(call(4));
  expect(send).toHaveBeenCalledTimes(4);
});

test("batcher keeps batching after a transient server error", async () => {
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    calls++;
    if (calls === 1) return new Response("Bad Gateway", { status: 502 });
    const body = JSON.parse(String(init!.body));
    return new Response(
      JSON.stringify(
        body.map((b: any) => ({
          jsonrpc: "2.0",
          id: b.id,
          result: b.params[0].data,
        })),
      ),
    );
  });
  const send = vi.fn(async (body: any) => body.params[0].data);
  const onSupport = vi.fn();
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send,
    onSupport,
  });

  // Note: The failed batch's calls go out singly and succeed.
  expect(
    await Promise.all([1, 2, 3].map((i) => batcher.request(call(i)))),
  ).toEqual(["0x1", "0x2", "0x3"]);
  expect(send).toHaveBeenCalledTimes(3);
  expect(onSupport).not.toHaveBeenCalledWith(false);

  // Note: The next calls are batched again.
  expect(
    await Promise.all([4, 5].map((i) => batcher.request(call(i)))),
  ).toEqual(["0x4", "0x5"]);
  expect(send).toHaveBeenCalledTimes(3);
  expect(onSupport).toHaveBeenCalledWith(true);
});

test("batcher sends single requests to an endpoint whose batches keep failing", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("Internal Server Error", { status: 500 }),
  );
  const send = vi.fn(async (body: any) => body.params[0].data);
  const onSupport = vi.fn();
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send,
    onSupport,
  });
  for (let i = 0; i < MAX_BATCH_SERVER_ERRORS; i++) {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response("Internal Server Error", { status: 500 }),
    );
    await Promise.all([1, 2].map((j) => batcher.request(call(j))));
  }
  expect(onSupport).toHaveBeenCalledWith(false);
  const before = send.mock.calls.length;
  await Promise.all([3, 4].map((j) => batcher.request(call(j))));
  expect(send.mock.calls.length).toBe(before + 2);
});

test("batcher matches responses by id, in any order, and rejects missing ones", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    // Note: Reversed, and the last call missing.
    return new Response(
      JSON.stringify(
        body
          .slice(0, -1)
          .reverse()
          .map((b: any) => ({
            jsonrpc: "2.0",
            id: b.id,
            result: b.params[0].data,
          })),
      ),
    );
  });
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send: vi.fn(),
  });
  const results = await Promise.allSettled(
    [1, 2, 3].map((i) => batcher.request(call(i))),
  );
  expect(results.slice(0, 2)).toEqual([
    { status: "fulfilled", value: "0x1" },
    { status: "fulfilled", value: "0x2" },
  ]);
  expect(results[2]!.status).toBe("rejected");
  expect(String((results[2] as PromiseRejectedResult).reason)).toContain(
    "Missing response in JSON-RPC batch",
  );
});

test("batcher rejects every call of a rate-limited batch, so each is retried", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
    }),
  );
  const send = vi.fn();
  const onSupport = vi.fn();
  const batcher = createBatcher({
    url: "http://node",
    timeout: 1_000,
    send,
    onSupport,
  });
  const results = await Promise.allSettled(
    [1, 2].map((i) => batcher.request(call(i))),
  );
  expect(results.every((r) => r.status === "rejected")).toBe(true);
  expect((results[0] as PromiseRejectedResult).reason.status).toBe(429);
  expect(send).not.toHaveBeenCalled();
  expect(onSupport).not.toHaveBeenCalled();
});

test("isPrivateHost", () => {
  for (const host of [
    "localhost",
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.5",
    "[::1]",
  ]) {
    expect(isPrivateHost(host), host).toBe(true);
  }
  for (const host of [
    "eth.example.com",
    "8.8.8.8",
    "172.32.0.1",
    "11.0.0.1",
    "localhost.example.com",
  ]) {
    expect(isPrivateHost(host), host).toBe(false);
  }
});
