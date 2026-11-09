import path from "node:path";
import { createClient } from "@ponder/client";
import { rimrafSync } from "rimraf";
import {
  type Address,
  createWalletClient,
  getAbiItem,
  http,
  parseEther,
  toEventSelector,
} from "viem";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ALICE, BOB } from "@/_test/constants.js";
import {
  createDatalakeServer,
  type DatalakeFault,
  type DatalakeServer,
} from "@/_test/datalake-server.js";
import { erc20ABI, factoryABI, revertABI } from "@/_test/generated.js";
import {
  setupAnvil,
  setupCommon,
  setupIsolatedDatabase,
} from "@/_test/setup.js";
import {
  createPair,
  deployErc20,
  deployFactory,
  deployRevert,
  mintErc20,
  swapPair,
  transferErc20,
  transferEth,
} from "@/_test/simulate.js";
import { anvil, getFreePort, publicClient, testClient } from "@/_test/utils.js";
import { start } from "@/bin/commands/start.js";
import { datalakeSetLimits } from "@/sync-datalake/index.js";
import * as schema from "./ponder.schema.js";

/**
 * The datalake path end to end: a Ponder app with every source kind the datalake serves runs
 * once from the test datalake (`_test/datalake-server.ts`, served from anvil) and once from
 * JSON-RPC only; every table must be identical. Variants cover the handoff to JSON-RPC at the
 * archive height, server faults, and pagination.
 */

const rootDir = path.join(".", "src", "_test", "e2e", "datalake");
beforeEach(() => {
  rimrafSync(path.join(rootDir, ".ponder"));
  rimrafSync(path.join(rootDir, "generated"));
});

beforeEach(setupCommon);
beforeEach(setupAnvil);
beforeEach(setupIsolatedDatabase);

const servers: DatalakeServer[] = [];
const ENV_KEYS = [
  "E2E_DATALAKE_URL",
  "E2E_STORE_ONLY",
  "PONDER_PIPELINED_FLUSH",
  "E2E_ERC20",
  "E2E_FACTORY",
  "E2E_FACTORY_START",
  "E2E_ALICE",
];
const defaultSetLimits = { ...datalakeSetLimits };
afterEach(async () => {
  Object.assign(datalakeSetLimits, defaultSetLimits);
  for (const key of ENV_KEYS) delete process.env[key];
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const rpcUrl = anvil.rpcUrls.default.http[0];

const wallet = (account: Address) =>
  createWalletClient({ chain: anvil, transport: http(), account });

/** Every kind of activity the app indexes; returns the head block. */
const simulate = async () => {
  const { address: erc20 } = await deployErc20({ sender: ALICE });
  const { address: factory } = await deployFactory({ sender: ALICE });
  await mintErc20({
    erc20,
    to: ALICE,
    amount: parseEther("100"),
    sender: ALICE,
  });
  await transferErc20({
    erc20,
    to: BOB,
    amount: parseEther("10"),
    sender: ALICE,
  });
  await transferErc20({
    erc20,
    to: ALICE,
    amount: parseEther("1"),
    sender: BOB,
  });

  // Note: Approve, then revoke (the app deletes the row).
  for (const amount of [parseEther("5"), 0n, parseEther("2")]) {
    await wallet(ALICE).writeContract({
      abi: erc20ABI,
      address: erc20,
      functionName: "approve",
      args: [BOB, amount],
    });
    await testClient.mine({ blocks: 1 });
  }

  const pair1 = await createPair({ factory, sender: ALICE });
  const pair2 = await createPair({ factory, sender: ALICE });
  for (const p of [pair1, pair2, pair1]) {
    await swapPair({
      pair: p.address,
      amount0Out: 1n,
      amount1Out: 2n,
      to: BOB,
      sender: ALICE,
    });
  }

  await transferEth({ to: BOB, amount: parseEther("1"), sender: ALICE });
  await transferEth({ to: ALICE, amount: parseEther("1"), sender: BOB });

  // Note: A reverted transaction from Alice: account sources skip it.
  const { address: revert } = await deployRevert({ sender: ALICE });
  await wallet(ALICE).writeContract({
    abi: revertABI,
    address: revert,
    functionName: "revert",
    args: [true],
    gas: 100_000n,
  });
  await testClient.mine({ blocks: 1 });

  // Note: Several transactions in one block.
  await testClient.setAutomine(false);
  await transferErc20({
    erc20,
    to: BOB,
    amount: 3n,
    sender: ALICE,
  }).catch(() => {});
  await testClient.setAutomine(true);
  await testClient.mine({ blocks: 3 });

  process.env.E2E_ERC20 = erc20;
  process.env.E2E_FACTORY = factory;
  process.env.E2E_FACTORY_START = String(Number(pair2.block.number));
  process.env.E2E_ALICE = ALICE;

  return Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
};

const TABLES = {
  account: schema.account,
  transfer: schema.transfer,
  aliceSend: schema.aliceSend,
  allowance: schema.allowance,
  pair: schema.pair,
  swap: schema.swap,
  aliceTransaction: schema.aliceTransaction,
  tick: schema.tick,
};

/** Poll `/status` until `chain` reached `block` (startup may wait for the datalake). */
const waitForBlock = async (port: number, block: number, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`http://localhost:${port}/status`).catch(
      () => undefined,
    );
    if (response?.status === 200) {
      const status = (await response.json()) as Record<
        string,
        { block?: { number: number } }
      >;
      if ((status.mainnet?.block?.number ?? -1) >= block) return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for block ${block}`);
};

const sortKey = (row: Record<string, unknown>) =>
  JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v));

const readTables = async (port: number) => {
  const client = createClient(`http://localhost:${port}/sql`, { schema });
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const [name, table] of Object.entries(TABLES)) {
    const rows = (await client.db.select().from(table as any)) as Record<
      string,
      unknown
    >[];
    tables[name] = rows.sort((a, b) =>
      sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0,
    );
  }
  return tables;
};

const startApp = async (schemaName: string) => {
  const port = await getFreePort();
  const shutdown = await start({
    cliOptions: {
      schema: schemaName,
      root: rootDir,
      config: "ponder.config.ts",
      logLevel: process.env.E2E_LOG_LEVEL ?? "error",
      logFormat: "pretty",
      command: "start",
      port,
      version: "0.0.0",
    },
  });
  return { port, shutdown: shutdown! };
};

/** Run the app to `head` and return every table, rows sorted. */
const runApp = async ({
  datalake,
  head,
  schemaName,
  timeoutMs = 15_000,
}: {
  datalake: DatalakeServer | undefined;
  head: number;
  schemaName: string;
  timeoutMs?: number;
}) => {
  if (datalake) process.env.E2E_DATALAKE_URL = datalake.url;
  else delete process.env.E2E_DATALAKE_URL;

  const { port, shutdown } = await startApp(schemaName);
  try {
    await waitForBlock(port, head, timeoutMs);
    return await readTables(port);
  } finally {
    await shutdown();
  }
};

const datalakeServer = async (
  options: Partial<Parameters<typeof createDatalakeServer>[0]> = {},
) => {
  const server = await createDatalakeServer({ rpcUrl, chainId: 1, ...options });
  servers.push(server);
  return server;
};

const queries = (server: DatalakeServer) =>
  server.requests.filter((r) => r.path === "/query");

test("datalake backfill equals the JSON-RPC backfill, table for table", async () => {
  const head = await simulate();
  const datalake = await datalakeServer();

  const fromDatalake = await runApp({ datalake, head, schemaName: "dl" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });

  expect(queries(datalake).length).toBeGreaterThan(0);
  // Note: No event request asks for the Factory source before its start block.
  const pairCreated = toEventSelector(
    getAbiItem({ abi: factoryABI, name: "PairCreated" }),
  );
  const start = Number(process.env.E2E_FACTORY_START ?? head);
  for (const { body } of queries(datalake)) {
    if (body!.joinTransactions !== true || body!.fromBlock >= start) continue;
    expect(body!.toBlock).toBeLessThan(start);
    for (const object of body!.logs ?? []) {
      expect(object.topic0 ?? []).not.toContain(pairCreated);
    }
  }
  // Note: One status check per run: every part of the run uses the same archive height.
  expect(datalake.requests.filter((r) => r.path === "/status").length).toBe(1);
  // Note: Every table has rows, so the comparison covers every handler.
  for (const [name, rows] of Object.entries(fromRpc)) {
    expect(rows.length, name).toBeGreaterThan(0);
  }
  expect(
    fromRpc.aliceTransaction!.some((r) => r.receiptStatus === "reverted"),
  ).toBe(false);
  expect(fromDatalake).toEqual(fromRpc);
}, 60_000);

test("handoff to JSON-RPC above the archive height", async () => {
  const head = await simulate();
  const archive = head - 9;
  const datalake = await datalakeServer({ archiveHeight: () => archive });

  const handoff = await runApp({ datalake, head, schemaName: "handoff" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });

  // Note: The datalake is never asked for blocks above its archive height.
  for (const request of queries(datalake)) {
    expect(request.body!.toBlock).toBeLessThanOrEqual(archive);
  }
  expect(handoff).toEqual(fromRpc);
}, 60_000);

test("small pages and a short block span give the same tables", async () => {
  const head = await simulate();
  const datalake = await datalakeServer({ maxObjects: 3, maxBlockSpan: 4 });

  const paged = await runApp({ datalake, head, schemaName: "paged" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });

  expect(queries(datalake).length).toBeGreaterThan(head / 4);
  expect(paged).toEqual(fromRpc);
}, 60_000);

test("transient faults are retried without changing the result", async () => {
  const head = await simulate();
  let n = 0;
  const faults: DatalakeFault[] = [
    { status: 503, code: "unavailable", retryAfter: 0 },
    "truncate",
    { status: 429, code: "rate_limited" },
    "behind",
    { status: 500, code: "internal" },
  ];
  const datalake = await datalakeServer({
    // Note: Every other query fails once, cycling through the fault kinds.
    fault: ({ path }) =>
      path === "/query" && n++ % 2 === 0
        ? faults[(n >> 1) % faults.length]
        : undefined,
  });

  const flaky = await runApp({ datalake, head, schemaName: "flaky" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });
  expect(flaky).toEqual(fromRpc);
}, 60_000);

test("an unreachable datalake falls back to JSON-RPC", async () => {
  const head = await simulate();
  const datalake = await datalakeServer();
  await datalake.close();

  // Note: Startup retries the datalake for 30 s before using JSON-RPC.
  const fallback = await runApp({
    datalake,
    head,
    schemaName: "down",
    timeoutMs: 60_000,
  });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });
  expect(fallback).toEqual(fromRpc);
}, 90_000);

test("a factory with more children than a set holds: chunked sets, few uploads", async () => {
  await simulate();
  // Note: 2 literal addresses, sets of 2..8 children: 23 pairs need several chunks, and a
  // single set of every child (what the server refuses above 8) would not fit.
  Object.assign(datalakeSetLimits, { literalAddresses: 2, maxSetAddresses: 8 });
  const factory = process.env.E2E_FACTORY as Address;
  for (let i = 0; i < 21; i++) {
    const { address } = await createPair({ factory, sender: ALICE });
    if (i % 3 === 0) {
      await swapPair({
        pair: address,
        amount0Out: 1n,
        amount1Out: 2n,
        to: BOB,
        sender: ALICE,
      });
    }
  }
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  // Note: Small pages, so the children grow across many requests.
  const datalake = await datalakeServer({ maxSetValues: 8, maxObjects: 4 });

  const chunked = await runApp({ datalake, head, schemaName: "chunked" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });
  expect(chunked).toEqual(fromRpc);
  // Note: Every pair created from the factory's start block, read from the chain.
  const created = await publicClient.getLogs({
    address: factory,
    event: getAbiItem({ abi: factoryABI, name: "PairCreated" }),
    fromBlock: BigInt(process.env.E2E_FACTORY_START!),
    toBlock: BigInt(head),
  });
  expect(fromRpc.pair!.length).toBe(created.length);
  expect(created.length).toBeGreaterThan(20);

  const creates = datalake.requests.filter((r) => r.path === "/v1/sets");
  expect(creates.length).toBeGreaterThan(0);
  for (const create of creates) {
    expect(create.body!.values.length).toBeLessThanOrEqual(8);
  }
  // Note: Each child is uploaded a few times, not once per request.
  const children = (
    await publicClient.getLogs({
      address: factory,
      event: getAbiItem({ abi: factoryABI, name: "PairCreated" }),
      fromBlock: 0n,
      toBlock: BigInt(head),
    })
  ).length;
  expect(datalake.setValuesUploaded()).toBeLessThanOrEqual(children * 4);
  // Note: Superseded chunks are deleted.
  expect(datalake.setCount()).toBeLessThanOrEqual(children / 8 + 3);
}, 120_000);

test("evicted sets are registered again", async () => {
  await simulate();
  Object.assign(datalakeSetLimits, { literalAddresses: 1, maxSetAddresses: 2 });
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  let n = 0;
  let datalake: DatalakeServer;
  datalake = await datalakeServer({
    maxObjects: 3,
    // Note: Every few queries the server forgets every set (idle sweep, eviction).
    fault: ({ path }) => {
      if (path === "/query" && ++n % 3 === 0) datalake.evictSets();
      return undefined;
    },
  });

  const evicted = await runApp({ datalake, head, schemaName: "evicted" });
  const fromRpc = await runApp({
    datalake: undefined,
    head,
    schemaName: "rpc",
  });
  expect(evicted).toEqual(fromRpc);
}, 60_000);

const isPostgres = Boolean(process.env.DATABASE_URL);

test.skipIf(isPostgres === false)(
  "pipelined commits give the same tables as sequential commits",
  async () => {
    const head = await simulate();
    process.env.E2E_STORE_ONLY = "1";
    const datalake = await datalakeServer({ maxObjects: 3 });

    const pipelined = await runApp({ datalake, head, schemaName: "pipelined" });
    process.env.PONDER_PIPELINED_FLUSH = "false";
    const sequential = await runApp({
      datalake,
      head,
      schemaName: "sequential",
    });
    expect(pipelined).toEqual(sequential);
  },
  60_000,
);

test.skipIf(isPostgres === false)(
  "stopping mid-backfill and starting again gives the same tables",
  async () => {
    const head = await simulate();
    process.env.E2E_STORE_ONLY = "1";
    // Note: Slow, small pages, so the first run stops part way.
    const datalake = await datalakeServer({ maxObjects: 2, queryDelayMs: 150 });
    process.env.E2E_DATALAKE_URL = datalake.url;

    const first = await startApp("resumed");
    const status = async () => {
      const response = await fetch(`http://localhost:${first.port}/status`);
      if (response.status !== 200) return -1;
      const body = (await response.json()) as Record<
        string,
        { block?: { number: number } }
      >;
      return body.mainnet?.block?.number ?? -1;
    };
    let reached = -1;
    for (let i = 0; i < 400 && reached < head / 3; i++) {
      await new Promise((r) => setTimeout(r, 25));
      reached = await status();
    }
    await first.shutdown();
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThan(head);

    const resumed = await runApp({ datalake, head, schemaName: "resumed" });
    const fromRpc = await runApp({
      datalake: undefined,
      head,
      schemaName: "rpc",
    });
    expect(resumed).toEqual(
      // Note: `tick.accounts` is -1 with E2E_STORE_ONLY in both.
      fromRpc,
    );
  },
  90_000,
);
