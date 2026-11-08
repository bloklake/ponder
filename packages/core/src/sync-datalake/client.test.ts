import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { createDatalakeClient } from "./client.js";

let server: Server | undefined;

afterEach(async () => {
  await new Promise((r) => server?.close(r));
  server = undefined;
});

/** `/status` that takes `delayMs` and rejects above `limit` requests in flight, like bl-auth. */
const startServer = async (limit: number, delayMs = 20) => {
  const seen = { inFlight: 0, max: 0, rejected: 0, served: 0 };
  server = createServer((_req, res) => {
    if (seen.inFlight >= limit) {
      seen.rejected++;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
      });
      res.end(
        JSON.stringify({
          error: {
            code: "too_many_in_flight",
            message: `${limit} requests of this key are still in flight; wait for one to finish`,
          },
        }),
      );
      return;
    }
    seen.inFlight++;
    seen.max = Math.max(seen.max, seen.inFlight);
    setTimeout(() => {
      seen.inFlight--;
      seen.served++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ chain_id: 1, archive_height: 100 }));
    }, delayMs);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
    seen,
  };
};

test("never has more than maxConcurrentRequests in flight", async () => {
  const { url, seen } = await startServer(100);
  const client = createDatalakeClient({
    url,
    apiKey: "k1",
    maxConcurrentRequests: 3,
  });
  await Promise.all(Array.from({ length: 20 }, () => client.status()));
  expect(seen.served).toBe(20);
  expect(seen.max).toBe(3);
});

test("clients with the same key share the slots", async () => {
  const { url, seen } = await startServer(100);
  const a = createDatalakeClient({
    url,
    apiKey: "k2",
    maxConcurrentRequests: 2,
  });
  const b = createDatalakeClient({
    url: `${url}/`,
    apiKey: "k2",
    maxConcurrentRequests: 2,
  });
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).status()),
  );
  expect(seen.max).toBe(2);
});

test("lowers its limit to the one a 429 too_many_in_flight names", async () => {
  const { url, seen } = await startServer(2);
  const client = createDatalakeClient({ url, apiKey: "k3" }); // default 4
  await Promise.all(Array.from({ length: 20 }, () => client.status()));
  expect(seen.served).toBe(20);
  expect(seen.max).toBe(2);
  // Note: Only the first burst can overshoot; after that the client stays under the limit.
  expect(seen.rejected).toBeLessThanOrEqual(2);
});
