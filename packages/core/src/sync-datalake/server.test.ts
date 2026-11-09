import { parseEther, toHex } from "viem";
import { beforeEach, expect, test } from "vitest";
import { ALICE, BOB } from "@/_test/constants.js";
import { expectSameAsRpc } from "@/_test/datalake.js";
import {
  createDatalakeServer,
  type DatalakeServer,
} from "@/_test/datalake-server.js";
import { setupAnvil } from "@/_test/setup.js";
import {
  deployErc20,
  deployRevert,
  mintErc20,
  transferErc20,
  transferEth,
} from "@/_test/simulate.js";
import { anvil, publicClient, testClient } from "@/_test/utils.js";
import { createDatalakeClient } from "./client.js";
import {
  DATALAKE_BLOCK_FIELDS,
  DATALAKE_LOG_FIELDS,
  DATALAKE_RECEIPT_FIELDS,
  DATALAKE_TRANSACTION_FIELDS,
  toFieldMap,
} from "./convert.js";

/**
 * The test datalake (`_test/datalake-server.ts`) against the JSON-RPC path: the same blocks
 * read through both must make the same `ponder_sync` rows. Every e2e datalake test builds on
 * this server, so it is checked here first.
 */

beforeEach(setupAnvil);

let server: DatalakeServer | undefined;
beforeEach(() => async () => {
  await server?.close();
  server = undefined;
});

const rpcUrl = anvil.rpcUrls.default.http[0];

const allFields = {
  block: toFieldMap(DATALAKE_BLOCK_FIELDS),
  transaction: toFieldMap([
    ...DATALAKE_TRANSACTION_FIELDS,
    ...DATALAKE_RECEIPT_FIELDS,
  ]),
  log: toFieldMap(DATALAKE_LOG_FIELDS),
};

/** Blocks, receipts and logs of `[from, to]` as a JSON-RPC node returns them. */
const rpcRange = async (from: number, to: number) => {
  const blocks: any[] = [];
  const receipts: any[] = [];
  for (let n = from; n <= to; n++) {
    blocks.push(
      await publicClient.request({
        method: "eth_getBlockByNumber",
        params: [toHex(n), true],
      }),
    );
    receipts.push(
      ...((await publicClient.request({
        method: "eth_getBlockReceipts" as any,
        params: [toHex(n)] as any,
      })) as any[]),
    );
  }
  return {
    blocks,
    receipts,
    logs: receipts.flatMap((r: any) => r.logs),
  };
};

const simulate = async () => {
  const { address } = await deployErc20({ sender: ALICE });
  await mintErc20({
    erc20: address,
    to: ALICE,
    amount: parseEther("10"),
    sender: ALICE,
  });
  await transferErc20({
    erc20: address,
    to: BOB,
    amount: parseEther("1"),
    sender: ALICE,
  });
  await transferEth({ to: BOB, amount: parseEther("1"), sender: ALICE });
  const revert = await deployRevert({ sender: ALICE });
  return { erc20: address, revert: revert.address };
};

test("every row of a range equals the JSON-RPC path's", async () => {
  await simulate();
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  server = await createDatalakeServer({ rpcUrl, chainId: 1 });
  const client = createDatalakeClient({ url: server.url });

  // Note: Every log, joined with its transaction, plus every transaction by sender.
  const page = await client.query({
    fromBlock: 1,
    toBlock: head,
    logs: [{}],
    joinTransactions: true,
    transactions: [{ from: [ALICE] }],
    fields: allFields,
  });
  expect(page.nextBlock).toBe(head + 1);
  expect(page.archiveHeight).toBe(head);

  const rpc = await rpcRange(1, head);
  // Note: Every block has a transaction from ALICE, so every block is in the page.
  expectSameAsRpc(page, 1, true, rpc);
});

test("blocks stream: matched blocks only, every block without a filter, intervals", async () => {
  const { erc20 } = await simulate();
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  server = await createDatalakeServer({ rpcUrl, chainId: 1 });
  const client = createDatalakeClient({ url: server.url });

  const logs = await client.query({
    fromBlock: 0,
    toBlock: head,
    logs: [{ address: [erc20] }],
    fields: { block: { number: true }, log: { blockNumber: true } },
  });
  const logBlocks = logs
    .logs!.toArray()
    .map((r: any) => Number(r.block_number));
  const blockNumbers = logs.blocks!.toArray().map((r: any) => Number(r.number));
  expect(blockNumbers).toEqual(Array.from(new Set(logBlocks)));

  const every = await client.query({
    fromBlock: 0,
    toBlock: head,
    fields: { block: { number: true } },
  });
  expect(every.blocks!.numRows).toBe(head + 1);
  expect(every.logs).toBeUndefined();
  expect(every.transactions).toBeUndefined();

  const sampled = await client.query({
    fromBlock: 0,
    toBlock: head,
    blockInterval: 3,
    blockOffset: 1,
    fields: { block: { number: true } },
  });
  expect(sampled.blocks!.toArray().map((r: any) => Number(r.number))).toEqual(
    Array.from({ length: head + 1 }, (_, n) => n).filter((n) => n % 3 === 1),
  );
});

test("pagination cuts on block boundaries and the span", async () => {
  await simulate();
  await testClient.mine({ blocks: 20 });
  const head = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
  server = await createDatalakeServer({
    rpcUrl,
    chainId: 1,
    maxBlockSpan: 7,
  });
  const client = createDatalakeClient({ url: server.url });

  const seen: number[] = [];
  let from = 0;
  while (from <= head) {
    const page = await client.query({
      fromBlock: from,
      toBlock: head,
      maxObjects: 2,
      fields: { block: { number: true } },
    });
    const numbers = page.blocks!.toArray().map((r: any) => Number(r.number));
    expect(numbers.length).toBeLessThanOrEqual(2);
    seen.push(...numbers);
    from = page.nextBlock;
  }
  expect(seen).toEqual(Array.from({ length: head + 1 }, (_, n) => n));

  const span = await client.query({
    fromBlock: 0,
    toBlock: head,
    fields: { block: { number: true } },
  });
  expect(head).toBeGreaterThan(7);
  expect(span.nextBlock).toBe(7);
});

test("validation errors use the API's envelope", async () => {
  server = await createDatalakeServer({ rpcUrl, chainId: 1 });
  const client = createDatalakeClient({ url: server.url });

  await expect(
    client.query({
      fromBlock: 0,
      toBlock: 0,
      logs: [{ addr: ["0x"] }],
      fields: { log: { address: true } },
    }),
  ).rejects.toMatchObject({ status: 400, code: "invalid_query" });
  await expect(
    client.query({
      fromBlock: 0,
      toBlock: 0,
      fields: { block: { nope: true } } as any,
    }),
  ).rejects.toMatchObject({ status: 400, code: "invalid_query" });
  await expect(
    client.query({
      fromBlock: 0,
      toBlock: 0,
      logs: [{ addressSet: "missing" }],
      fields: { log: { address: true } },
    }),
  ).rejects.toMatchObject({ status: 404, code: "unknown_set" });
});

test("sets: content-addressed, size limit", async () => {
  server = await createDatalakeServer({ rpcUrl, chainId: 1, maxSetValues: 2 });
  const client = createDatalakeClient({ url: server.url });
  const a = await client.createSet("address", [ALICE, BOB]);
  const b = await client.createSet("address", [BOB, ALICE]);
  expect(a).toBe(b);
  await expect(
    client.createSet("address", [
      ALICE,
      BOB,
      "0x0000000000000000000000000000000000000001",
    ]),
  ).rejects.toMatchObject({ status: 400 });
});
