import { onchainTable } from "ponder";

export const pair = onchainTable("pair", (t) => ({
  address: t.hex().primaryKey(),
  syncs: t.integer().notNull(),
  swaps: t.integer().notNull(),
  reserve0: t.bigint().notNull(),
  reserve1: t.bigint().notNull(),
  volume0: t.bigint().notNull(),
  volume1: t.bigint().notNull(),
  lastBlock: t.bigint().notNull(),
}));

export const swap = onchainTable("swap", (t) => ({
  id: t.text().primaryKey(),
  pair: t.hex().notNull(),
  sender: t.hex().notNull(),
  to: t.hex().notNull(),
  amount0In: t.bigint().notNull(),
  amount1In: t.bigint().notNull(),
  amount0Out: t.bigint().notNull(),
  amount1Out: t.bigint().notNull(),
  txFrom: t.hex().notNull(),
  blockTimestamp: t.bigint().notNull(),
}));
