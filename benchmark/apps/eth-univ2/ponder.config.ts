import { createConfig, factory } from "ponder";
import { parseAbi, parseAbiItem } from "viem";

// Factory with tens of thousands of children: every Uniswap v2 pair since the factory's
// deployment (block 10,000,835) is a child, and the window indexes their swaps and syncs.
// The datalake sends the children as server-side sets (aligned chunks) instead of a literal
// list. BENCH_DATALAKE_URL switches the historical source to the datalake.
const startBlock = Number(process.env.BENCH_START_BLOCK ?? 12_964_001);
const endBlock = Number(process.env.BENCH_END_BLOCK ?? 12_965_999);

export default createConfig({
  chains: {
    mainnet: {
      id: 1,
      rpc: process.env.PONDER_RPC_URL_1!,
      ...(process.env.BENCH_DATALAKE_URL
        ? {
            datalake: {
              url: process.env.BENCH_DATALAKE_URL,
              apiKey: process.env.BENCH_DATALAKE_KEY,
            },
          }
        : {}),
    },
  },
  contracts: {
    Pair: {
      chain: "mainnet",
      abi: parseAbi([
        "event Sync(uint112 reserve0, uint112 reserve1)",
        "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
      ]),
      address: factory({
        address: "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f",
        event: parseAbiItem(
          "event PairCreated(address indexed token0, address indexed token1, address pair, uint256)",
        ),
        parameter: "pair",
        startBlock: 10_000_835,
      }),
      startBlock,
      endBlock,
    },
  },
});
