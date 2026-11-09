import { ponder } from "ponder:registry";
import { pair, swap } from "ponder:schema";

const empty = {
  syncs: 0,
  swaps: 0,
  reserve0: 0n,
  reserve1: 0n,
  volume0: 0n,
  volume1: 0n,
};

ponder.on("Pair:Sync", async ({ event, context }) => {
  await context.db
    .insert(pair)
    .values({
      ...empty,
      address: event.log.address,
      syncs: 1,
      reserve0: event.args.reserve0,
      reserve1: event.args.reserve1,
      lastBlock: event.block.number,
    })
    .onConflictDoUpdate((row) => ({
      syncs: row.syncs + 1,
      reserve0: event.args.reserve0,
      reserve1: event.args.reserve1,
      lastBlock: event.block.number,
    }));
});

ponder.on("Pair:Swap", async ({ event, context }) => {
  const { amount0In, amount1In, amount0Out, amount1Out } = event.args;
  await context.db.insert(swap).values({
    id: event.id,
    pair: event.log.address,
    sender: event.args.sender,
    to: event.args.to,
    amount0In,
    amount1In,
    amount0Out,
    amount1Out,
    txFrom: event.transaction.from,
    blockTimestamp: event.block.timestamp,
  });
  await context.db
    .insert(pair)
    .values({
      ...empty,
      address: event.log.address,
      swaps: 1,
      volume0: amount0In + amount0Out,
      volume1: amount1In + amount1Out,
      lastBlock: event.block.number,
    })
    .onConflictDoUpdate((row) => ({
      swaps: row.swaps + 1,
      volume0: row.volume0 + amount0In + amount0Out,
      volume1: row.volume1 + amount1In + amount1Out,
      lastBlock: event.block.number,
    }));
});
