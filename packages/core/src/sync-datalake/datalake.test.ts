import { parseEther } from "viem";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ALICE, BOB, EMPTY_LOG_FILTER } from "@/_test/constants.js";
import {
  createDatalakeServer,
  type DatalakeServer,
} from "@/_test/datalake-server.js";
import { context, setupAnvil, setupCommon } from "@/_test/setup.js";
import {
  createPair,
  deployErc20,
  deployFactory,
  mintErc20,
} from "@/_test/simulate.js";
import {
  anvil,
  getChain,
  getPairWithFactoryIndexingBuild,
  publicClient,
} from "@/_test/utils.js";
import type { Chain, Filter, LogFactory } from "@/internal/types.js";
import { createDatalakeClient, DatalakeAccessError } from "./client.js";
import {
  getDatalake,
  getDatalakeChildAddresses,
  isDatalakeSupported,
} from "./index.js";

beforeEach(setupCommon);
beforeEach(setupAnvil);

const servers: DatalakeServer[] = [];
afterEach(async () => {
  delete process.env.PONDER_DATALAKE_MAX_BLOCK;
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const rpcUrl = anvil.rpcUrls.default.http[0];

const server = async (
  options: Partial<Parameters<typeof createDatalakeServer>[0]> = {},
) => {
  const s = await createDatalakeServer({ rpcUrl, chainId: 1, ...options });
  servers.push(s);
  return s;
};

const chainWith = (url: string, id = 1, apiKey?: string): Chain => ({
  ...getChain(),
  id,
  datalake: { url, ...(apiKey ? { apiKey } : {}) },
});

const logFilters: Filter[] = [EMPTY_LOG_FILTER];

test("isDatalakeSupported()", () => {
  expect(isDatalakeSupported([EMPTY_LOG_FILTER])).toBe(true);
  expect(
    isDatalakeSupported([
      { type: "block", interval: 2, offset: 0 } as unknown as Filter,
    ]),
  ).toBe(true);
  expect(
    isDatalakeSupported([
      {
        type: "transaction",
        fromAddress: ALICE,
        toAddress: undefined,
      } as unknown as Filter,
    ]),
  ).toBe(true);
  // Note: Transaction filters on factory children, traces and transfers use JSON-RPC.
  expect(
    isDatalakeSupported([
      {
        type: "transaction",
        fromAddress: { type: "log" },
        toAddress: undefined,
      } as unknown as Filter,
    ]),
  ).toBe(false);
  expect(isDatalakeSupported([{ type: "trace" } as unknown as Filter])).toBe(
    false,
  );
  expect(
    isDatalakeSupported([
      EMPTY_LOG_FILTER,
      { type: "transfer" } as unknown as Filter,
    ]),
  ).toBe(false);
});

test("getDatalake() reads the archive height once per build", async () => {
  await deployErc20({ sender: ALICE });
  const s = await server();
  const chain = chainWith(s.url);

  const [a, b] = await Promise.all([
    getDatalake({ common: context.common, chain, filters: logFilters }),
    getDatalake({ common: context.common, chain, filters: logFilters }),
  ]);
  expect(a).toBe(b);
  expect(a!.archiveHeight).toBe(
    Number(await publicClient.getBlockNumber({ cacheTime: 0 })),
  );
  expect(s.requests.filter((r) => r.path === "/status").length).toBe(1);

  // Note: A new build (new chain object, e.g. a `ponder dev` reload) checks again.
  await getDatalake({
    common: context.common,
    chain: { ...chain },
    filters: logFilters,
  });
  expect(s.requests.filter((r) => r.path === "/status").length).toBe(2);
});

test("getDatalake() without config, with unsupported sources, or without data", async () => {
  const s = await server({ archiveHeight: () => null });
  expect(
    await getDatalake({
      common: context.common,
      chain: getChain(),
      filters: logFilters,
    }),
  ).toBeUndefined();
  expect(
    await getDatalake({
      common: context.common,
      chain: chainWith(s.url),
      filters: [{ type: "trace" } as unknown as Filter],
    }),
  ).toBeUndefined();
  // Note: Unsupported sources are decided before any request.
  expect(s.requests.length).toBe(0);
  expect(
    await getDatalake({
      common: context.common,
      chain: chainWith(s.url),
      filters: logFilters,
    }),
  ).toBeUndefined();
});

test("getDatalake() rejects a datalake of another chain", async () => {
  const s = await server({ chainId: 10 });
  await expect(
    getDatalake({
      common: context.common,
      chain: chainWith(s.url),
      filters: logFilters,
    }),
  ).rejects.toThrow("serves chain 10");
});

test("getDatalake() uses JSON-RPC when the status check fails", async () => {
  const s = await server({
    fault: () => ({ status: 401, code: "unauthorized" }),
  });
  expect(
    await getDatalake({
      common: context.common,
      chain: chainWith(s.url),
      filters: logFilters,
    }),
  ).toBeUndefined();
});

test("getDatalake() PONDER_DATALAKE_MAX_BLOCK caps the archive height", async () => {
  await deployErc20({ sender: ALICE });
  await deployErc20({ sender: ALICE });
  process.env.PONDER_DATALAKE_MAX_BLOCK = "1";
  const s = await server();
  const datalake = await getDatalake({
    common: context.common,
    chain: chainWith(s.url),
    filters: logFilters,
  });
  expect(datalake!.archiveHeight).toBe(1);
});

test("getDatalakeChildAddresses() pages through creations, first block per child", async () => {
  const { address: factory } = await deployFactory({ sender: ALICE });
  const pairs: { address: string; block: number }[] = [];
  for (let i = 0; i < 5; i++) {
    const { address, block } = await createPair({ factory, sender: ALICE });
    pairs.push({ address, block: Number(block.number) });
  }
  // Note: Unrelated logs in between.
  const { address: erc20 } = await deployErc20({ sender: BOB });
  await mintErc20({ erc20, to: ALICE, amount: parseEther("1"), sender: BOB });

  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  const s = await server({ maxObjects: 2 });
  const datalake = await getDatalake({
    common: context.common,
    chain: chainWith(s.url),
    filters: logFilters,
  });

  const { eventCallbacks } = getPairWithFactoryIndexingBuild({
    address: factory,
  });
  const factoryOf = (eventCallbacks[0]!.filter as { address: LogFactory })
    .address;

  const children = await getDatalakeChildAddresses({
    datalake: datalake!,
    factory: factoryOf,
    toBlock: head,
  });
  expect(Array.from(children.entries())).toEqual(
    pairs.map((p) => [p.address, p.block]),
  );
  // Note: Several pages (2 objects each).
  expect(s.requests.filter((r) => r.path === "/query").length).toBeGreaterThan(
    2,
  );

  // Note: Up to a block: only the children created by then.
  const early = await getDatalakeChildAddresses({
    datalake: datalake!,
    factory: factoryOf,
    toBlock: pairs[1]!.block,
  });
  expect(Array.from(early.keys())).toEqual(
    pairs.slice(0, 2).map((p) => p.address),
  );

  // Note: The factory's own block range bounds the discovery.
  const bounded = await getDatalakeChildAddresses({
    datalake: datalake!,
    factory: {
      ...factoryOf,
      fromBlock: pairs[2]!.block,
      toBlock: pairs[3]!.block,
    },
    toBlock: head,
  });
  expect(Array.from(bounded.keys())).toEqual(
    pairs.slice(2, 4).map((p) => p.address),
  );
});

test("getDatalake() stops on a refused API key instead of failing the first query", async () => {
  const s = await server({ apiKeys: ["good"] });
  await expect(
    getDatalake({
      common: context.common,
      chain: chainWith(s.url, 1, "bad"),
      filters: logFilters,
    }),
  ).rejects.toBeInstanceOf(DatalakeAccessError);
  await expect(
    getDatalake({
      common: context.common,
      chain: chainWith(s.url),
      filters: logFilters,
    }),
  ).rejects.toThrow("missing_api_key");
  // Note: Refused keys are not retried.
  expect(s.requests.filter((r) => r.path === "/v1/account").length).toBe(2);

  const ok = await getDatalake({
    common: context.common,
    chain: chainWith(s.url, 1, "good"),
    filters: logFilters,
  });
  expect(ok).toBeDefined();
});

test("getDatalake() accepts a datalake without accounts", async () => {
  const s = await server();
  const datalake = await getDatalake({
    common: context.common,
    chain: chainWith(s.url),
    filters: logFilters,
  });
  expect(datalake).toBeDefined();
});

test("client: a project out of balance stops with the server's message, without retries", async () => {
  const s = await server({
    fault: ({ path }) =>
      path === "/query"
        ? {
            status: 402,
            code: "balance_exhausted",
            message: "top up at https://example.test/pay",
          }
        : undefined,
  });
  const client = createDatalakeClient({ url: s.url });
  const error = await client
    .query({ fromBlock: 0, toBlock: 0, fields: { block: { number: true } } })
    .catch((e) => e);
  expect(error).toBeInstanceOf(DatalakeAccessError);
  expect(error.message).toContain("https://example.test/pay");
  expect(s.requests.filter((r) => r.path === "/query").length).toBe(1);

  // Note: The set quota is not an access error.
  const quota = await createDatalakeServer({
    rpcUrl,
    chainId: 1,
    fault: () => ({ status: 403, code: "quota_exceeded" }),
  });
  servers.push(quota);
  const setError = await createDatalakeClient({ url: quota.url })
    .createSet("address", [ALICE])
    .catch((e) => e);
  expect(setError).not.toBeInstanceOf(DatalakeAccessError);
  expect(setError.code).toBe("quota_exceeded");
});
