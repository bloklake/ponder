declare const ponder: import("@/index.js").Virtual.Registry<
  typeof import("../ponder.config.js").default,
  typeof import("../ponder.schema.js")
>;

declare const schema: typeof import("../ponder.schema.js");

// @ts-expect-error
// biome-ignore lint/suspicious/noRedeclare: Generated registry imports intentionally shadow the local declarations.
import { ponder } from "ponder:registry";
// @ts-expect-error
// biome-ignore lint/suspicious/noRedeclare: Generated registry imports intentionally shadow the local declarations.
import schema from "ponder:schema";
import { count } from "drizzle-orm";
import { erc20ABI } from "../../../generated.js";

ponder.on(
  "Erc20:Transfer(address indexed from, address indexed to, uint256 amount)",
  async ({ event, context }) => {
    const { from, to, amount } = event.args;
    for (const [address, delta] of [
      [from, -amount],
      [to, amount],
    ] as const) {
      const onchainBalance = await context.client.readContract({
        abi: erc20ABI,
        address: event.log.address,
        functionName: "balanceOf",
        args: [address],
      });
      await context.db
        .insert(schema.account)
        .values({ address, balance: delta, transfers: 1, onchainBalance })
        .onConflictDoUpdate((row) => ({
          balance: row.balance + delta,
          transfers: row.transfers + 1,
          onchainBalance,
        }));
    }

    const { block, transaction, log } = event;
    await context.db.insert(schema.transfer).values({
      id: event.id,
      from,
      to,
      amount,
      logIndex: log.logIndex,
      logAddress: log.address,
      blockNumber: block.number,
      blockHash: block.hash,
      blockTimestamp: block.timestamp,
      blockParentHash: block.parentHash,
      blockMiner: block.miner,
      blockGasLimit: block.gasLimit,
      blockGasUsed: block.gasUsed,
      blockBaseFee: block.baseFeePerGas ?? null,
      blockLogsBloom: block.logsBloom!,
      blockStateRoot: block.stateRoot,
      blockSize: block.size,
      txHash: transaction.hash,
      txIndex: transaction.transactionIndex,
      txFrom: transaction.from,
      txTo: transaction.to,
      txInput: transaction.input,
      txValue: transaction.value,
      txNonce: transaction.nonce,
      txGas: transaction.gas,
      txGasPrice: transaction.gasPrice ?? null,
      txMaxFee: transaction.maxFeePerGas ?? null,
      txMaxPriorityFee: transaction.maxPriorityFeePerGas ?? null,
      txType: transaction.type,
      txR: transaction.r,
      txS: transaction.s,
      txV: transaction.v ?? null,
    });
  },
);

ponder.on(
  "AliceSends:Transfer(address indexed from, address indexed to, uint256 amount)",
  async ({ event, context }) => {
    await context.db.insert(schema.aliceSend).values({
      id: event.id,
      to: event.args.to,
      amount: event.args.amount,
    });
  },
);

ponder.on("Erc20:Approval", async ({ event, context }) => {
  const { owner, spender, amount } = event.args;
  if (amount === 0n) {
    // Note: E2E_STORE_ONLY keeps to store methods a pipelined batch can run (no delete, no
    // raw SQL); otherwise every batch with one of these goes the sequential path.
    if (process.env.E2E_STORE_ONLY) {
      await context.db
        .insert(schema.allowance)
        .values({ owner, spender, amount })
        .onConflictDoUpdate({ amount });
    } else {
      await context.db.delete(schema.allowance, { owner, spender });
    }
    return;
  }
  await context.db
    .insert(schema.allowance)
    .values({ owner, spender, amount })
    .onConflictDoUpdate({ amount });
});

ponder.on("Factory:PairCreated", async ({ event, context }) => {
  await context.db.insert(schema.pair).values({
    address: event.args.pair,
    index: event.args.pairIndex,
    createdBlock: event.block.number,
    swaps: 0,
  });
});

ponder.on("Pair:Swap", async ({ event, context }) => {
  const receipt = event.transactionReceipt;
  await context.db.insert(schema.swap).values({
    id: event.id,
    pair: event.log.address,
    sender: event.args.sender,
    to: event.args.to,
    receiptStatus: receipt.status,
    receiptGasUsed: receipt.gasUsed,
    receiptCumulativeGasUsed: receipt.cumulativeGasUsed,
    receiptEffectiveGasPrice: receipt.effectiveGasPrice,
    receiptLogsBloom: receipt.logsBloom,
    receiptContractAddress: receipt.contractAddress ?? null,
    receiptFrom: receipt.from,
    receiptTo: receipt.to,
    receiptType: receipt.type,
  });
  // Note: The pair row may not exist when the factory source starts later.
  const row = await context.db.find(schema.pair, {
    address: event.log.address,
  });
  if (row) {
    await context.db
      .update(schema.pair, { address: event.log.address })
      .set({ swaps: row.swaps + 1 });
  }
});

for (const direction of ["from", "to"] as const) {
  ponder.on(`Alice:transaction:${direction}`, async ({ event, context }) => {
    await context.db
      .insert(schema.aliceTransaction)
      .values({
        hash: event.transaction.hash,
        direction,
        to: event.transaction.to,
        value: event.transaction.value,
        input: event.transaction.input,
        receiptStatus: event.transactionReceipt.status,
        receiptGasUsed: event.transactionReceipt.gasUsed,
        contractAddress: event.transactionReceipt.contractAddress ?? null,
      })
      .onConflictDoUpdate({ direction: "both" });
  });
}

ponder.on("Every3:block", async ({ event, context }) => {
  const [row] = process.env.E2E_STORE_ONLY
    ? [{ n: -1 }]
    : await context.db.sql.select({ n: count() }).from(schema.account);
  await context.db.insert(schema.tick).values({
    number: event.block.number,
    hash: event.block.hash,
    timestamp: event.block.timestamp,
    accounts: row!.n,
  });
});
