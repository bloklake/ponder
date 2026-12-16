# Ponder

[![CI status][ci-badge]][ci-url]
[![Version][version-badge]][version-url]
[![Telegram chat][tg-badge]][tg-url]
[![License][license-badge]][license-url]

Ponder is an open-source TypeScript framework for EVM data indexing.

## Bloklake fork

This is [Bloklake](https://www.bloklake.com/indexers)'s fork of Ponder 0.18.10. It backfills
historical blocks from the Bloklake API instead of paging through JSON-RPC: one request covers
thousands of blocks for all of an app's filters and returns only the matching logs, with their
transactions and block headers. Your indexing functions, schema and results are unchanged; the
only change is a `datalake` entry on the chain:

```ts
// ponder.config.ts
chains: {
  mainnet: {
    id: 1,
    rpc: process.env.PONDER_RPC_URL_1,
    datalake: {
      // Robinhood Chain (4663): https://rh.api.bloklake.com
      // Elysium (99901): https://elysium.api.bloklake.com
      url: "https://eth.api.bloklake.com",
      apiKey: process.env.BLOKLAKE_API_KEY,
    },
  },
},
```

JSON-RPC is still used for blocks after the API's archive height, live indexing, call traces,
native transfers and accounts whose address comes from a factory. A datalake request stays under
the API key's in-flight limit (`maxConcurrentRequests`, default 4) and honours `Retry-After`.

### Benchmark

Stock Ponder 0.18.2 over JSON-RPC against this fork (then also on 0.18.2) over the Bloklake API, on 8 apps (November
2026). Same app, same block range, fresh database. Both produced identical tables (row counts and
a content hash of every table match).

| Workload | Blocks | Stock Ponder + JSON-RPC | This fork + Bloklake | Faster | Less data |
|---|---|---|---|---|---|
| USDC transfers | 7,000 | 221 s · 3.5 GB | 22 s · 154 MB | 10× | 23× |
| USDT balances | 6,000 | 244 s · 3.2 GB | 36 s · 189 MB | 7× | 17× |
| WETH balances + daily volume | 12,000 | 276 s · 5.9 GB | 28 s · 158 MB | 10× | 38× |
| Every ERC-20 transfer | 500 | 77 s · 416 MB | 20 s · 91 MB | 4× | 5× |
| Uniswap v4 (PoolManager) | 20,000 | 374 s · 9.7 GB | 38 s · 267 MB | 10× | 36× |
| Aave v3 | 300,000 | 1,218 s · 57.9 GB | 36 s · 284 MB | 34× | 204× |
| Lido stETH | 400,000 | 748 s · 32.4 GB | 21 s · 100 MB | 35× | 324× |
| Every ERC-20 transfer (Robinhood Chain) | 150,000 | 644 s · 307 MB | 30 s · 227 MB | 22× | 1.4× |

Setup: a 2-vCPU ARM server, each run capped at 1.5 CPUs and 2 GB of memory, Postgres 16 on the
same machine. The JSON-RPC side used our own archive nodes (Reth, Nitro) with no rate limits, the
best case for RPC; the Bloklake side used the production API with an ordinary key. "Data" is the
bytes the machine received during the run. One run per configuration, so treat the numbers as
indicative.

### Use the fork

The fork isn't published to npm. Each release on GitHub has a package file (`ponder-<version>.tgz`)
that you install in your app in place of the `ponder` package from npm. Everything else in your
app stays the same: `ponder dev`, `ponder start`, `ponder codegen` and the rest work as usual.

You need Node.js 22.12 or later and a Bloklake API key:
[get one in the dashboard](https://dashboard.bloklake.com).

**1. Install it in your app**

```bash
cd /path/to/your-ponder-app
npm install https://github.com/bloklake/ponder/releases/download/v0.18.10-bloklake.1/ponder-0.18.10.tgz
# or: pnpm add <same URL> / yarn add <same URL>
```

Your `package.json` now points at the release file instead of a version number. Starting a new
app? Create it with `npm create ponder@latest` as usual, then run the install above. The fork's
other dependencies, `@ponder/utils` included, still come from npm. The latest release is on the
[releases page](https://github.com/bloklake/ponder/releases).

<details>
<summary>Or build the package yourself</summary>

You also need pnpm (`corepack enable` gives you the version this repo pins).

```bash
git clone https://github.com/bloklake/ponder
cd ponder
pnpm install
pnpm --filter @ponder/utils build
cd packages/core
pnpm build
pnpm pack        # writes packages/core/ponder-0.18.10.tgz
```

Copy the file into your app and commit it, so CI, Docker builds and teammates get the same build
without cloning this repo:

```bash
cd /path/to/your-ponder-app
mkdir -p vendor
cp /path/to/ponder/packages/core/ponder-0.18.10.tgz vendor/
npm install ./vendor/ponder-0.18.10.tgz     # package.json: "ponder": "file:./vendor/ponder-0.18.10.tgz"
```

</details>

**2. Point a chain at the Bloklake API**

Add a `datalake` entry to each chain you want backfilled from Bloklake (see the config at the top
of this section), and put the key in `.env.local`:

```bash
PONDER_RPC_URL_1=https://...       # still needed: live blocks, traces, factory accounts
BLOKLAKE_API_KEY=bl_live_...
```

| Chain | Chain ID | `datalake.url` |
|---|---|---|
| Ethereum | 1 | `https://eth.api.bloklake.com` |
| Robinhood Chain | 4663 | `https://rh.api.bloklake.com` |
| Elysium | 99901 | `https://elysium.api.bloklake.com` |

On a pay-as-you-go key, which allows one request in flight per chain, also set
`maxConcurrentRequests: 1` in the `datalake` entry. Otherwise some requests are turned away and
retried: harmless and not billed, but slower.

**3. Check it's working**

Run `ponder dev` or `ponder start`. At the start of the backfill the log shows
`Using datalake for backfill` for each chain that uses the API. Two warnings mean that chain is
backfilled over JSON-RPC instead. The app still indexes, only more slowly:

- `Datalake is unreachable; using JSON-RPC`: check `datalake.url`.
- `Datalake does not support trace, transfer or factory account sources yet`: the app uses call
  traces, native transfers or factory accounts, which the API doesn't serve yet.

A wrong or missing API key makes the first datalake request fail with a 401 error.

**Updating:** run the install command again with the newer release's URL from the
[releases page](https://github.com/bloklake/ponder/releases). If you build it yourself, pull
this repo, rebuild and replace the `.tgz` in `vendor/`.

Upstream
Ponder is MIT; Bloklake's changes are under the Elastic License 2.0 (see [LICENSING.md](LICENSING.md)):
you may run and modify them, including commercially, for your own indexers, but not offer them
as a hosted indexing service. [UPSTREAM.md](UPSTREAM.md) says how the fork tracks upstream.

The rest of this README is upstream's.

## Documentation

Visit [ponder.sh](https://ponder.sh) for documentation, guides, and the API reference.

## Support

Join [Ponder's telegram chat](https://t.me/pondersh) for support, feedback, and general chatter.

## Features

* Index any contract or account on any EVM-compatible chain
* Write indexed data to Postgres
* Query indexed data over HTTP using GraphQL or SQL
* Build rapidly with a powerful local development server
* Deploy anywhere that runs Node.js or Bun

## Quickstart

### 1. Run `create-ponder`

You will be asked for a project name, and if you are using a [template](https://ponder.sh/docs/api-reference/create-ponder#templates) (recommended).

After the prompts, the CLI will create a project directory, install dependencies, and initialize a git repository.

```bash
bun create ponder
# or
pnpm create ponder
# or
npm init ponder@latest
```

### 2. Start the development server

Ponder has a development server that automatically reloads when you save changes in any project file. It also prints `console.log` statements and errors encountered while running your code.

First, `cd` into your project directory, then start the server.

```bash
bun dev
# or
pnpm dev
# or
npm run dev
```

### 3. Specify contracts & chains

Ponder fetches event logs for the contracts in `ponder.config.ts`, and passes those events to the indexing functions you write.

```ts
// ponder.config.ts

import { createConfig } from "ponder";
import { BaseRegistrarAbi } from "./abis/BaseRegistrar";
 
export default createConfig({
  chains: {
    mainnet: { 
      id: 1,
      rpc: "https://eth-mainnet.g.alchemy.com/v2/...",
    },
  },
  contracts: {
    BaseRegistrar: {
      abi: BaseRegistrarAbi,
      chain: "mainnet",
      address: "0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85",
      startBlock: 9380410,
    },
  },
});
```

### 4. Define your schema

The `ponder.schema.ts` file specifies the database schema, which should match the shape of your application's data model.

```ts
// ponder.schema.ts

import { onchainTable } from "ponder";

export const ensName = onchainTable("ens_name", (t) => ({
  name: p.text().primaryKey(),
  owner: p.text().notNull(),
  registeredAt: p.integer().notNull(),
}));
```

### 5. Write indexing functions

Files in the `src/` directory contain **indexing functions**, which are TypeScript functions that process a contract event. The purpose of these functions is to write indexed data to the database.

```ts
// src/BaseRegistrar.ts

import { ponder } from "ponder:registry";
import schema from "ponder:schema";

ponder.on("BaseRegistrar:NameRegistered", async ({ event, context }) => {
  const { name, owner } = event.params;

  await context.db.insert(schema.ensName).values({
    name: name,
    owner: owner,
    registeredAt: event.block.timestamp,
  });
});
```

### 6. Query the GraphQL API

Ponder automatically generates a GraphQL API based on your `ponder.schema.ts` file. The API serves data that you inserted in your indexing functions.

```ts
{
  ensNames(limit: 2) {
    items {
      name
      owner
      registeredAt
    }
  }
}
```

```json
{
  "ensNames": {
    "items": [
      {
        "name": "vitalik.eth",
        "owner": "0x0904Dac3347eA47d208F3Fd67402D039a3b99859",
        "registeredAt": 1580345271
      },
      {
        "name": "joe.eth",
        "owner": "0x6109DD117AA5486605FC85e040ab00163a75c662",
        "registeredAt": 1580754710
      }
    ]
  }
}
```

That's it! Visit [ponder.sh](https://ponder.sh) for documentation, guides for deploying to production, and the API reference.

## Contributing

If you're interested in contributing to Ponder, please read the [contribution guide](/.github/CONTRIBUTING.md).

## Packages

- [`ponder`](https://www.npmjs.com/package/ponder)
- [`@ponder/client`](https://www.npmjs.com/package/@ponder/client)
- [`@ponder/react`](https://www.npmjs.com/package/@ponder/react)
- [`@ponder/utils`](https://www.npmjs.com/package/@ponder/utils)
- [`create-ponder`](https://www.npmjs.com/package/create-ponder)

## About

This is Bloklake's fork of Ponder. Bloklake's changes are licensed under the
[Elastic License 2.0](LICENSE-ELASTIC): you may use and run them yourself, but not offer them to
others as a hosted or managed service. See [LICENSING.md](LICENSING.md) for which code is under
which license.

Upstream Ponder is MIT-licensed open-source software.

[ci-badge]: https://github.com/ponder-sh/ponder/actions/workflows/main.yml/badge.svg
[ci-url]: https://github.com/ponder-sh/ponder/actions/workflows/main.yml
[tg-badge]: https://img.shields.io/endpoint?color=neon&logo=telegram&label=chat&url=https%3A%2F%2Ftg.sumanjay.workers.dev%2Fpondersh
[tg-url]: https://t.me/pondersh
[license-badge]: https://img.shields.io/npm/l/ponder?label=License
[license-url]: https://github.com/ponder-sh/ponder/blob/main/LICENSE
[version-badge]: https://img.shields.io/npm/v/ponder
[version-url]: https://github.com/ponder-sh/ponder/releases
