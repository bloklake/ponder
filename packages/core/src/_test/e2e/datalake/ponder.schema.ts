import { onchainTable, primaryKey } from "../../../drizzle/onchain.js";

export const account = onchainTable("account", (t) => ({
  address: t.hex().primaryKey(),
  balance: t.bigint().notNull(),
  transfers: t.integer().notNull(),
  /** `balanceOf` read with `readContract` at the event's block. */
  onchainBalance: t.bigint(),
}));

export const transfer = onchainTable("transfer", (t) => ({
  id: t.text().primaryKey(),
  from: t.hex().notNull(),
  to: t.hex().notNull(),
  amount: t.bigint().notNull(),
  logIndex: t.integer().notNull(),
  logAddress: t.hex().notNull(),
  blockNumber: t.bigint().notNull(),
  blockHash: t.hex().notNull(),
  blockTimestamp: t.bigint().notNull(),
  blockParentHash: t.hex().notNull(),
  blockMiner: t.hex().notNull(),
  blockGasLimit: t.bigint().notNull(),
  blockGasUsed: t.bigint().notNull(),
  blockBaseFee: t.bigint(),
  blockLogsBloom: t.hex().notNull(),
  blockStateRoot: t.hex().notNull(),
  blockSize: t.bigint().notNull(),
  txHash: t.hex().notNull(),
  txIndex: t.integer().notNull(),
  txFrom: t.hex().notNull(),
  txTo: t.hex(),
  txInput: t.hex().notNull(),
  txValue: t.bigint().notNull(),
  txNonce: t.integer().notNull(),
  txGas: t.bigint().notNull(),
  txGasPrice: t.bigint(),
  txMaxFee: t.bigint(),
  txMaxPriorityFee: t.bigint(),
  txType: t.text().notNull(),
  txR: t.hex(),
  txS: t.hex(),
  txV: t.bigint(),
}));

export const aliceSend = onchainTable("alice_send", (t) => ({
  id: t.text().primaryKey(),
  to: t.hex().notNull(),
  amount: t.bigint().notNull(),
}));

export const allowance = onchainTable(
  "allowance",
  (t) => ({
    owner: t.hex().notNull(),
    spender: t.hex().notNull(),
    amount: t.bigint().notNull(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.owner, table.spender] }) }),
);

export const pair = onchainTable("pair", (t) => ({
  address: t.hex().primaryKey(),
  index: t.bigint().notNull(),
  createdBlock: t.bigint().notNull(),
  swaps: t.integer().notNull(),
}));

export const swap = onchainTable("swap", (t) => ({
  id: t.text().primaryKey(),
  pair: t.hex().notNull(),
  sender: t.hex().notNull(),
  to: t.hex().notNull(),
  receiptStatus: t.text().notNull(),
  receiptGasUsed: t.bigint().notNull(),
  receiptCumulativeGasUsed: t.bigint().notNull(),
  receiptEffectiveGasPrice: t.bigint().notNull(),
  receiptLogsBloom: t.hex().notNull(),
  receiptContractAddress: t.hex(),
  receiptFrom: t.hex().notNull(),
  receiptTo: t.hex(),
  receiptType: t.text().notNull(),
}));

export const aliceTransaction = onchainTable("alice_transaction", (t) => ({
  hash: t.hex().primaryKey(),
  direction: t.text().notNull(),
  to: t.hex(),
  value: t.bigint().notNull(),
  input: t.hex().notNull(),
  receiptStatus: t.text().notNull(),
  receiptGasUsed: t.bigint().notNull(),
  contractAddress: t.hex(),
}));

export const tick = onchainTable("tick", (t) => ({
  number: t.bigint().primaryKey(),
  hash: t.hex().notNull(),
  timestamp: t.bigint().notNull(),
  /** Rows in `account` when the block was indexed, read with raw SQL. */
  accounts: t.integer().notNull(),
}));
