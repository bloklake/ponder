import { type Address, getAbiItem } from "viem";
import { factory } from "@/config/address.js";
import { createConfig } from "../../../config/index.js";
import { erc20ABI, factoryABI, pairABI } from "../../generated.js";

/**
 * A Ponder app as users write them, for the datalake e2e tests: every source kind the
 * datalake serves (contract logs with and without topic filters, a factory, accounts,
 * blocks), receipts, `readContract`, raw SQL and deletes. Addresses come from the test.
 */

const poolId = Number(process.env.VITEST_POOL_ID ?? 1);
const env = (name: string) => process.env[name] as Address;

function getDatabase() {
  if (process.env.DATABASE_URL) {
    const databaseUrl = new URL(process.env.DATABASE_URL);
    databaseUrl.pathname = `/vitest_${poolId}`;
    const connectionString = databaseUrl.toString();
    return { kind: "postgres", connectionString } as const;
  } else {
    return { kind: "pglite", directory: "memory://" } as const;
  }
}

export default createConfig({
  database: getDatabase(),
  chains: {
    mainnet: {
      id: 1,
      rpc: `http://127.0.0.1:8545/${poolId}`,
      pollingInterval: 100,
      ...(process.env.E2E_DATALAKE_URL
        ? { datalake: { url: process.env.E2E_DATALAKE_URL } }
        : {}),
    },
  },
  contracts: {
    Erc20: {
      chain: "mainnet",
      abi: erc20ABI,
      address: env("E2E_ERC20"),
    },
    AliceSends: {
      chain: "mainnet",
      abi: erc20ABI,
      address: env("E2E_ERC20"),
      filter: {
        event:
          "Transfer(address indexed from, address indexed to, uint256 amount)",
        args: { from: env("E2E_ALICE") },
      },
    },
    Pair: {
      chain: "mainnet",
      abi: pairABI,
      address: factory({
        address: env("E2E_FACTORY"),
        event: getAbiItem({ abi: factoryABI, name: "PairCreated" }),
        parameter: "pair",
      }),
      includeTransactionReceipts: true,
    },
    Factory: {
      chain: "mainnet",
      abi: factoryABI,
      address: env("E2E_FACTORY"),
      // Note: Starts later than the other sources.
      startBlock: Number(process.env.E2E_FACTORY_START ?? 0),
    },
  },
  accounts: {
    Alice: {
      chain: "mainnet",
      address: env("E2E_ALICE"),
    },
  },
  blocks: {
    Every3: {
      chain: "mainnet",
      interval: 3,
      startBlock: 2,
    },
  },
});
