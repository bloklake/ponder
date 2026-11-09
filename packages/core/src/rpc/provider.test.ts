import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { encodeFunctionData, parseEther, toHex } from "viem";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ALICE } from "@/_test/constants.js";
import { erc20ABI } from "@/_test/generated.js";
import { context, setupAnvil, setupCommon } from "@/_test/setup.js";
import { deployErc20, mintErc20 } from "@/_test/simulate.js";
import { anvil, getChain, publicClient } from "@/_test/utils.js";
import { createRpc } from "./index.js";

/**
 * `createRpc` against providers that misbehave the way hosted ones do: a per-second request
 * limit (counting every call of a batch, as providers bill them), and an endpoint that is down.
 * Every request must still resolve, with the node's answer.
 */

beforeEach(setupCommon);
beforeEach(setupAnvil);

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

const upstream = anvil.rpcUrls.default.http[0];

/** A provider in front of anvil; `handle` may answer instead of forwarding. */
const provider = async (
  handle: (calls: number) => { status: number; body: string } | undefined,
) => {
  const stats = { requests: 0, calls: 0, refused: 0 };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(text);
    const calls = Array.isArray(body) ? body.length : 1;
    stats.requests++;
    const answer = handle(calls);
    if (answer !== undefined) {
      stats.refused++;
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
      return;
    }
    stats.calls += calls;
    const response = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
    });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, stats };
};

/** At most `limit` calls per second, a 429 for the whole request above it. */
const rateLimited = (limit: number) => {
  let second = 0;
  let used = 0;
  return (calls: number) => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) {
      second = now;
      used = 0;
    }
    if (used + calls > limit) {
      return {
        status: 429,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: 429, message: "Too Many Requests" },
        }),
      };
    }
    used += calls;
    return undefined;
  };
};

const workload = async () => {
  const { address } = await deployErc20({ sender: ALICE });
  await mintErc20({
    erc20: address,
    to: ALICE,
    amount: parseEther("1"),
    sender: ALICE,
  });
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  const data = encodeFunctionData({
    abi: erc20ABI,
    functionName: "balanceOf",
    args: [ALICE],
  });
  // Note: `eth_call`s are batched, block requests are not.
  const requests = [
    ...Array.from({ length: 300 }, (_, i) => ({
      method: "eth_call" as const,
      params: [{ to: address, data }, toHex(1 + (i % head))] as const,
    })),
    ...Array.from({ length: 60 }, (_, i) => ({
      method: "eth_getBlockByNumber" as const,
      params: [toHex(i % (head + 1)), false] as const,
    })),
  ];
  const expected = await Promise.all(
    requests.map((r) => publicClient.request(r as any)),
  );
  return { requests, expected };
};

test("createRpc() completes every request against a rate-limited provider", async () => {
  const { requests, expected } = await workload();
  const { url, stats } = await provider(rateLimited(150));
  const rpc = createRpc({
    common: context.common,
    chain: { ...getChain(), rpc: url },
  });

  const results = await Promise.all(requests.map((r) => rpc.request(r as any)));
  expect(results).toEqual(expected);
  // Note: The limit was hit, and the client backed off rather than giving up.
  expect(stats.refused).toBeGreaterThan(0);
}, 60_000);

test("createRpc() uses the healthy endpoint when another one is down", async () => {
  const { requests, expected } = await workload();
  const down = await provider(() => ({
    status: 503,
    body: JSON.stringify({ message: "Service Unavailable" }),
  }));
  const up = await provider(() => undefined);
  const rpc = createRpc({
    common: context.common,
    chain: { ...getChain(), rpc: [down.url, up.url] },
  });

  const results = await Promise.all(requests.map((r) => rpc.request(r as any)));
  expect(results).toEqual(expected);
  expect(up.stats.calls).toBeGreaterThan(0);
}, 60_000);
