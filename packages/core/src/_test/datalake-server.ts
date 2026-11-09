import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  Binary,
  type DataType,
  Field,
  FixedSizeBinary,
  List,
  makeBuilder,
  makeData,
  RecordBatch,
  Schema,
  Struct,
  Table,
  tableToIPC,
  Uint8,
  Uint32,
  Uint64,
} from "apache-arrow";

/**
 * A datalake API for tests, served from a JSON-RPC node (anvil): `GET /status`, `POST /query`
 * and `POST /v1/sets`, with the hosted API's semantics (see bl-mvp `docs/end-user`):
 *
 * - streams in wire order (transactions, logs, blocks), only the selected columns, snake_case;
 * - the `blocks` stream holds every block of the range without a `logs`/`transactions`
 *   filter, otherwise the blocks with a match; `blockInterval`/`blockOffset` apply after that;
 * - `joinTransactions` adds the transactions of matched logs;
 * - pagination by object count (whole blocks), plus a block span;
 * - validation of keys, fields and limits with the API's error envelope;
 * - sets: content-addressed, per-create value limit, values-per-minute limit, eviction.
 *
 * `fault` injects failures per request; `requests` records every request for assertions.
 */

type Json = Record<string, any>;

type Kind = "u64" | "u32" | "u8" | "bin" | `b${number}` | "accessList";

/** `[output name, DSL name, kind, nullable]` per selectable field. */
const BLOCK_FIELDS: [string, string, Kind, boolean][] = [
  ["number", "number", "u64", false],
  ["hash", "hash", "b32", false],
  ["parent_hash", "parentHash", "b32", false],
  ["timestamp", "timestamp", "u64", false],
  ["size", "size", "u64", false],
  ["gas_used", "gasUsed", "u64", false],
  ["gas_limit", "gasLimit", "u64", false],
  ["base_fee_per_gas", "baseFeePerGas", "b16", true],
  ["state_root", "stateRoot", "b32", false],
  ["transactions_root", "transactionsRoot", "b32", false],
  ["receipts_root", "receiptsRoot", "b32", false],
  ["logs_bloom", "logsBloom", "b256", false],
  ["difficulty", "difficulty", "b16", true],
  ["total_difficulty", "totalDifficulty", "b16", true],
  ["miner", "miner", "b20", false],
  ["nonce", "nonce", "b8", true],
  ["sha3_uncles", "sha3Uncles", "b32", false],
  ["mix_hash", "mixHash", "b32", true],
  ["extra_data", "extraData", "bin", false],
  ["withdrawals_root", "withdrawalsRoot", "b32", true],
  ["blob_gas_used", "blobGasUsed", "u64", true],
  ["excess_blob_gas", "excessBlobGas", "u64", true],
  ["parent_beacon_block_root", "parentBeaconBlockRoot", "b32", true],
];

const TRANSACTION_FIELDS: [string, string, Kind, boolean][] = [
  ["block_number", "blockNumber", "u64", false],
  ["transaction_index", "transactionIndex", "u32", false],
  ["hash", "hash", "b32", false],
  ["from", "from", "b20", false],
  ["to", "to", "b20", true],
  ["value", "value", "b16", false],
  ["input", "input", "bin", false],
  ["nonce", "nonce", "u64", false],
  ["gas", "gas", "u64", false],
  ["gas_price", "gasPrice", "b16", true],
  ["max_fee_per_gas", "maxFeePerGas", "b16", true],
  ["max_priority_fee_per_gas", "maxPriorityFeePerGas", "b16", true],
  ["gas_used", "gasUsed", "u64", false],
  ["cumulative_gas_used", "cumulativeGasUsed", "u64", false],
  ["effective_gas_price", "effectiveGasPrice", "b16", false],
  ["status", "status", "u8", true],
  ["type", "type", "u8", false],
  ["access_list", "accessList", "accessList", true],
  ["logs_bloom", "logsBloom", "b256", false],
  ["chain_id", "chainId", "u64", true],
  ["v", "v", "u64", false],
  ["r", "r", "b32", false],
  ["s", "s", "b32", false],
  ["y_parity", "yParity", "u8", true],
  ["contract_address", "contractAddress", "b20", true],
  ["sighash", "sighash", "b4", true],
];

const LOG_FIELDS: [string, string, Kind, boolean][] = [
  ["block_number", "blockNumber", "u64", false],
  ["log_index", "logIndex", "u32", false],
  ["transaction_hash", "transactionHash", "b32", false],
  ["transaction_index", "transactionIndex", "u32", false],
  ["address", "address", "b20", false],
  ["topic0", "topic0", "b32", true],
  ["topic1", "topic1", "b32", true],
  ["topic2", "topic2", "b32", true],
  ["topic3", "topic3", "b32", true],
  ["data", "data", "bin", false],
  ["block_timestamp", "blockTimestamp", "u64", true],
];

const arrowType = (kind: Kind): DataType => {
  switch (kind) {
    case "u64":
      return new Uint64();
    case "u32":
      return new Uint32();
    case "u8":
      return new Uint8();
    case "bin":
      return new Binary();
    case "accessList":
      return new List(
        new Field(
          "item",
          new Struct([
            new Field("address", new FixedSizeBinary(20), false),
            new Field(
              "storage_keys",
              new List(new Field("item", new FixedSizeBinary(32), false)),
              false,
            ),
          ]),
          false,
        ),
      );
    default:
      return new FixedSizeBinary(Number(kind.slice(1)));
  }
};

const bytes = (hex: string | null | undefined, width?: number) => {
  if (hex === null || hex === undefined) return null;
  let body = hex.slice(2);
  if (body.length % 2 === 1) body = `0${body}`;
  if (width !== undefined) {
    // Note: Quantities (r, s, amounts) are big-endian, left-padded to the width.
    body = body.padStart(width * 2, "0");
    if (body.length > width * 2) throw new Error(`${hex} wider than ${width}`);
  }
  return new Uint8Array(Buffer.from(body, "hex"));
};

const value = (kind: Kind, raw: any): unknown => {
  if (raw === null || raw === undefined) return null;
  switch (kind) {
    case "u64":
      return BigInt(raw);
    case "u32":
    case "u8":
      return Number(raw);
    case "bin":
      return bytes(raw);
    case "accessList":
      return (raw as { address: string; storageKeys: string[] }[]).map(
        (entry) => ({
          address: bytes(entry.address, 20),
          storage_keys: entry.storageKeys.map((key) => bytes(key, 32)),
        }),
      );
    default:
      return bytes(raw, Number(kind.slice(1)));
  }
};

type RpcBlock = Json & { transactions: Json[] };
type ChainBlock = { block: RpcBlock; receipts: Json[] };

export type DatalakeFault =
  | { status: number; code?: string; message?: string; retryAfter?: number }
  | "truncate"
  | "behind"
  | undefined;

export type DatalakeServerOptions = {
  /** JSON-RPC node the data comes from. */
  rpcUrl: string;
  chainId: number;
  /** Archive height; defaults to the node's latest block. `null`: no data yet. */
  archiveHeight?: () => number | null | undefined;
  /** Largest `maxObjects` (default and cap 100,000 on the hosted API). */
  maxObjects?: number;
  /** Most blocks per response (50,000 on the hosted API). */
  maxBlockSpan?: number;
  /** Most values in one `/v1/sets` create (100,000 on the hosted API). */
  maxSetValues?: number;
  /** Set values created per minute (1,000,000 on the hosted API). */
  setValuesPerMinute?: number;
  /** Filter objects per row type (256). */
  maxFilterObjects?: number;
  /** Requests in flight per key (`429 too_many_in_flight` above it). */
  maxInFlight?: number;
  /**
   * Accepted API keys (`x-bl-api-key`); every endpoint but `/status` then needs one, and
   * `/v1/account` exists. Without it the server has no accounts (`/v1/account` is a 404).
   */
  apiKeys?: string[];
  /** Delay before answering each query, in milliseconds. */
  queryDelayMs?: number;
  /** Called for every request; a fault replaces the normal answer. */
  fault?: (request: { path: string; body: Json | undefined }) => DatalakeFault;
};

export type DatalakeServer = {
  url: string;
  /** Every request received, in order. */
  requests: { path: string; body: Json | undefined }[];
  /** Values uploaded through `/v1/sets`, in total. */
  setValuesUploaded: () => number;
  /** Forget every set (as eviction or the idle sweep would). */
  evictSets: () => void;
  /** Sets currently held. */
  setCount: () => number;
  /** Most requests that were in flight at once. */
  maxInFlightSeen: () => number;
  close: () => Promise<void>;
};

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const HEX_WIDTH: Record<string, number> = {
  address: 20,
  topic0: 32,
  topic1: 32,
  topic2: 32,
  topic3: 32,
  from: 20,
  to: 20,
  sighash: 4,
};

export const createDatalakeServer = async (
  options: DatalakeServerOptions,
): Promise<DatalakeServer> => {
  const {
    rpcUrl,
    chainId,
    maxObjects: maxObjectsCap = 100_000,
    maxBlockSpan = 50_000,
    maxSetValues = 100_000,
    setValuesPerMinute = 1_000_000,
    maxFilterObjects = 256,
    maxInFlight = Number.POSITIVE_INFINITY,
  } = options;

  const requests: DatalakeServer["requests"] = [];
  const sets = new Map<string, { kind: string; values: Set<string> }>();
  let uploaded = 0;
  const uploads: { at: number; n: number }[] = [];
  let inFlight = 0;
  let maxInFlightSeen = 0;

  let rpcId = 0;
  const rpc = async (method: string, params: unknown[]) => {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    });
    const body = (await response.json()) as { result?: any; error?: any };
    if (body.error) throw new Error(JSON.stringify(body.error));
    return body.result;
  };

  const head = async () => {
    const override = options.archiveHeight?.();
    if (override === null) return -1;
    if (override !== undefined) return override;
    return Number(await rpc("eth_blockNumber", []));
  };

  // Note: Blocks are fetched per request (anvil state is reverted between tests).
  const getBlock = async (n: number): Promise<ChainBlock> => {
    const hex = `0x${n.toString(16)}`;
    const [block, receipts] = await Promise.all([
      rpc("eth_getBlockByNumber", [hex, true]),
      rpc("eth_getBlockReceipts", [hex]),
    ]);
    return { block, receipts };
  };

  const send = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const setValues = (kind: string, id: unknown, where: string) => {
    const set = sets.get(String(id));
    if (set === undefined || set.kind !== kind) {
      throw new ApiError(404, "unknown_set", `${where}: unknown set ${id}`);
    }
    return set.values;
  };

  const hexList = (raw: unknown, key: string, where: string) => {
    if (Array.isArray(raw) === false) {
      throw new ApiError(400, "invalid_query", `${where}.${key}: not an array`);
    }
    return (raw as unknown[]).map((v, i) => {
      if (
        typeof v !== "string" ||
        /^0x[0-9a-fA-F]*$/.test(v) === false ||
        v.length !== 2 + HEX_WIDTH[key]! * 2
      ) {
        throw new ApiError(
          400,
          "invalid_query",
          `${where}.${key}[${i}]: expected ${HEX_WIDTH[key]} bytes of hex`,
        );
      }
      return v.toLowerCase();
    });
  };

  /** Compile a filter object: field → allowed lowercase values (`undefined` = any). */
  const compile = (
    object: Json,
    where: string,
    keys: string[],
    setKeys: Record<string, [string, string]>,
  ) => {
    const out = new Map<string, Set<string>>();
    for (const key of Object.keys(object)) {
      if (keys.includes(key) === false && key in setKeys === false) {
        throw new ApiError(
          400,
          "invalid_query",
          `unknown key "${key}" in ${where}`,
        );
      }
    }
    for (const key of keys) {
      if (object[key] === undefined) continue;
      const list = hexList(object[key], key, where);
      if (list.length > 100_000) {
        throw new ApiError(400, "invalid_query", `${where}.${key}: too many`);
      }
      out.set(key, new Set([...(out.get(key) ?? []), ...list]));
    }
    for (const [setKey, [field, kind]] of Object.entries(setKeys)) {
      if (object[setKey] === undefined) continue;
      out.set(
        field,
        new Set([
          ...(out.get(field) ?? []),
          ...setValues(kind, object[setKey], where),
        ]),
      );
    }
    return out;
  };

  const matches = (
    compiled: Map<string, Set<string>>,
    get: (field: string) => string | null | undefined,
  ) => {
    for (const [field, allowed] of compiled) {
      const v = get(field);
      if (
        v === null ||
        v === undefined ||
        allowed.has(v.toLowerCase()) === false
      )
        return false;
    }
    return true;
  };

  const selected = (
    table: [string, string, Kind, boolean][],
    fields: Json | undefined,
    rowType: string,
  ) => {
    const out: [string, string, Kind, boolean][] = [];
    if (fields === undefined) return out;
    const wanted = new Set<string>();
    for (const [name, on] of Object.entries(fields)) {
      if (rowType === "log" && name === "topics") {
        if (on) for (const t of [0, 1, 2, 3]) wanted.add(`topic${t}`);
        continue;
      }
      if (table.some(([, dsl]) => dsl === name) === false) {
        throw new ApiError(
          400,
          "invalid_query",
          `unknown field "${name}" in fields.${rowType}`,
        );
      }
      if (on) wanted.add(name);
    }
    for (const entry of table) if (wanted.has(entry[1])) out.push(entry);
    return out;
  };

  const ipc = (
    rowType: string,
    columns: [string, string, Kind, boolean][],
    rows: Json[],
    metadata: Map<string, string>,
  ) => {
    const fields = columns.map(
      ([name, , kind, nullable]) => new Field(name, arrowType(kind), nullable),
    );
    const schema = new Schema(
      fields,
      new Map([...metadata, ["bl.row_type", rowType]]),
    );
    if (rows.length === 0) return tableToIPC(new Table(schema), "stream");
    const children = columns.map(([name, , kind], i) => {
      const builder = makeBuilder({
        type: fields[i]!.type,
        nullValues: [null, undefined],
      });
      for (const row of rows) builder.append(value(kind, row[name]) as never);
      return builder.finish().flush();
    });
    const batch = new RecordBatch(
      schema,
      makeData({
        type: new Struct(fields),
        length: rows.length,
        nullCount: 0,
        children,
      }),
    );
    return tableToIPC(new Table(schema, [batch]), "stream");
  };

  const query = async (body: Json, behind = false) => {
    const allowed = [
      "fromBlock",
      "toBlock",
      "maxObjects",
      "blockInterval",
      "blockOffset",
      "joinTransactions",
      "strictFields",
      "logs",
      "transactions",
      "fields",
    ];
    if ("traces" in body) {
      throw new ApiError(
        400,
        "invalid_query",
        "traces are not supported in v1",
      );
    }
    for (const key of Object.keys(body)) {
      if (allowed.includes(key) === false) {
        throw new ApiError(400, "invalid_query", `unknown key "${key}"`);
      }
    }
    const logFilters: Json[] = body.logs ?? [];
    const txFilters: Json[] = body.transactions ?? [];
    for (const [name, list] of [
      ["logs", logFilters],
      ["transactions", txFilters],
    ] as const) {
      if (list.length > maxFilterObjects) {
        throw new ApiError(
          400,
          "invalid_query",
          `${name}: ${list.length} filter objects, at most ${maxFilterObjects}`,
        );
      }
    }
    const blockColumns = selected(BLOCK_FIELDS, body.fields?.block, "block");
    const txColumns = selected(
      TRANSACTION_FIELDS,
      body.fields?.transaction,
      "transaction",
    );
    const logColumns = selected(LOG_FIELDS, body.fields?.log, "log");
    if (blockColumns.length + txColumns.length + logColumns.length === 0) {
      throw new ApiError(400, "invalid_query", "no fields selected");
    }
    if (logFilters.length > 0 && logColumns.length === 0) {
      throw new ApiError(400, "invalid_query", "no fields selected for logs");
    }
    const join = body.joinTransactions === true;
    if ((txFilters.length > 0 || join) && txColumns.length === 0) {
      throw new ApiError(
        400,
        "invalid_query",
        "no fields selected for transactions",
      );
    }
    if (join && logFilters.length === 0) {
      throw new ApiError(
        400,
        "invalid_query",
        "joinTransactions needs a logs filter",
      );
    }
    const interval: number | undefined = body.blockInterval;
    const offset: number = body.blockOffset ?? 0;
    if (interval !== undefined) {
      if (interval < 1 || offset >= interval || blockColumns.length === 0) {
        throw new ApiError(400, "invalid_query", "bad blockInterval");
      }
    }

    const compiledLogs = logFilters.map((f, i) =>
      compile(
        f,
        `logs[${i}]`,
        ["address", "topic0", "topic1", "topic2", "topic3"],
        {
          addressSet: ["address", "address"],
          topic0Set: ["topic0", "topic"],
          topic1Set: ["topic1", "topic"],
          topic2Set: ["topic2", "topic"],
          topic3Set: ["topic3", "topic"],
        },
      ),
    );
    const compiledTxs = txFilters.map((f, i) => {
      if ("status" in f || "type" in f) {
        throw new ApiError(400, "unsupported", "not in the test server");
      }
      return compile(f, `transactions[${i}]`, ["from", "to", "sighash"], {
        fromSet: ["from", "address"],
        toSet: ["to", "address"],
      });
    });

    const fromBlock: number = body.fromBlock ?? 0;
    // Note: A lagging replica: archive height below the request, no rows,
    // `next_block = fromBlock`.
    const archiveHeight = behind ? fromBlock - 1 : await head();
    const requestedTo: number = body.toBlock ?? archiveHeight;
    if (fromBlock > requestedTo) {
      throw new ApiError(
        400,
        "invalid_query",
        `fromBlock (${fromBlock}) is greater than toBlock (${requestedTo})`,
      );
    }
    const toBlock = Math.min(
      requestedTo,
      archiveHeight,
      fromBlock + maxBlockSpan - 1,
    );
    const maxObjects = Math.min(
      body.maxObjects ?? maxObjectsCap,
      maxObjectsCap,
    );

    const txRows: Json[] = [];
    const logRows: Json[] = [];
    const blockRows: Json[] = [];
    let objects = 0;
    let last = fromBlock - 1;
    const filtered = logFilters.length > 0 || txFilters.length > 0;
    for (let n = fromBlock; n <= toBlock; n++) {
      const { block, receipts } = await getBlock(n);
      const receiptOf = new Map(receipts.map((r) => [r.transactionHash, r]));
      const blockLogs: Json[] = [];
      const txIndexes = new Set<number>();
      for (const receipt of receipts) {
        for (const log of receipt.logs as Json[]) {
          const topic = (t: number) => log.topics[t] ?? null;
          const isMatch = compiledLogs.some((c) =>
            matches(c, (field) =>
              field === "address" ? log.address : topic(Number(field.slice(5))),
            ),
          );
          if (isMatch === false) continue;
          blockLogs.push({
            block_number: log.blockNumber,
            log_index: log.logIndex,
            transaction_hash: log.transactionHash,
            transaction_index: log.transactionIndex,
            address: log.address,
            topic0: topic(0),
            topic1: topic(1),
            topic2: topic(2),
            topic3: topic(3),
            data: log.data,
            block_timestamp: block.timestamp,
          });
          if (join) txIndexes.add(Number(log.transactionIndex));
        }
      }
      for (const tx of block.transactions) {
        const isMatch = compiledTxs.some((c) =>
          matches(c, (field) =>
            field === "sighash" ? (tx.input as string).slice(0, 10) : tx[field],
          ),
        );
        if (isMatch) txIndexes.add(Number(tx.transactionIndex));
      }
      const blockTxs = block.transactions
        .filter((tx) => txIndexes.has(Number(tx.transactionIndex)))
        .map((tx) => {
          const receipt = receiptOf.get(tx.hash)!;
          return {
            block_number: tx.blockNumber,
            transaction_index: tx.transactionIndex,
            hash: tx.hash,
            from: tx.from,
            to: tx.to ?? null,
            value: tx.value,
            input: tx.input,
            nonce: tx.nonce,
            gas: tx.gas,
            gas_price: tx.gasPrice ?? null,
            max_fee_per_gas: tx.maxFeePerGas ?? null,
            max_priority_fee_per_gas: tx.maxPriorityFeePerGas ?? null,
            gas_used: receipt.gasUsed,
            cumulative_gas_used: receipt.cumulativeGasUsed,
            effective_gas_price: receipt.effectiveGasPrice,
            status: receipt.status ?? null,
            type: tx.type,
            access_list: tx.accessList ?? null,
            logs_bloom: receipt.logsBloom,
            chain_id: tx.chainId ?? null,
            v: tx.v,
            r: tx.r,
            s: tx.s,
            y_parity: tx.yParity ?? null,
            contract_address: receipt.contractAddress ?? null,
            sighash:
              (tx.input as string).length >= 10
                ? (tx.input as string).slice(0, 10)
                : null,
          };
        });
      const hasBlock =
        blockColumns.length > 0 &&
        (filtered === false || blockLogs.length + blockTxs.length > 0) &&
        (interval === undefined || n % interval === offset);
      if (hasBlock) {
        blockRows.push({
          number: block.number,
          hash: block.hash,
          parent_hash: block.parentHash,
          timestamp: block.timestamp,
          size: block.size,
          gas_used: block.gasUsed,
          gas_limit: block.gasLimit,
          base_fee_per_gas: block.baseFeePerGas ?? null,
          state_root: block.stateRoot,
          transactions_root: block.transactionsRoot,
          receipts_root: block.receiptsRoot,
          logs_bloom: block.logsBloom,
          difficulty: block.difficulty ?? null,
          total_difficulty: block.totalDifficulty ?? null,
          miner: block.miner,
          nonce: block.nonce ?? null,
          sha3_uncles: block.sha3Uncles,
          mix_hash: block.mixHash ?? null,
          extra_data: block.extraData,
          withdrawals_root: block.withdrawalsRoot ?? null,
          blob_gas_used: block.blobGasUsed ?? null,
          excess_blob_gas: block.excessBlobGas ?? null,
          parent_beacon_block_root: block.parentBeaconBlockRoot ?? null,
        });
      }
      txRows.push(...blockTxs);
      logRows.push(...blockLogs);
      objects += (hasBlock ? 1 : 0) + blockTxs.length + blockLogs.length;
      last = n;
      if (objects >= maxObjects) break;
    }

    const streams: [string, [string, string, Kind, boolean][], Json[]][] = [];
    if (txFilters.length > 0 || join)
      streams.push(["transactions", txColumns, txRows]);
    if (logFilters.length > 0) streams.push(["logs", logColumns, logRows]);
    if (blockColumns.length > 0)
      streams.push(["blocks", blockColumns, blockRows]);

    const metadata = new Map<string, string>([
      ["bl.streams", streams.map(([name]) => name).join(",")],
      ["bl.archive_height", String(archiveHeight)],
      ["bl.from_block", String(fromBlock)],
      ["bl.to_block", String(last)],
      // Note: A request past the head answers no rows and `next_block = fromBlock`.
      ["bl.next_block", String(last + 1)],
      ["bl.objects", String(objects)],
      ["bl.unavailable_fields", ""],
    ]);
    const parts: Uint8Array[] = [];
    for (const [name, columns, rows] of streams) {
      parts.push(ipc(name, columns, rows, metadata));
    }
    return Buffer.concat(parts);
  };

  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return undefined;
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url!, "http://x").pathname;
    const body = await readBody(req);
    requests.push({ path, body });

    const fault = options.fault?.({ path, body });
    if (fault !== undefined && fault !== "truncate" && fault !== "behind") {
      return send(
        res,
        fault.status,
        {
          error: {
            code: fault.code ?? "internal",
            message: fault.message ?? "injected",
          },
        },
        fault.retryAfter !== undefined
          ? { "retry-after": String(fault.retryAfter) }
          : {},
      );
    }

    if (options.apiKeys !== undefined && path !== "/status") {
      const key = req.headers["x-bl-api-key"];
      if (key === undefined) {
        throw new ApiError(401, "missing_api_key", "send your API key");
      }
      if (options.apiKeys.includes(String(key)) === false) {
        throw new ApiError(401, "invalid_api_key", "unknown key");
      }
    }

    if (req.method === "GET" && path === "/v1/account") {
      if (options.apiKeys === undefined) {
        return send(res, 404, { error: { code: "not_found", message: path } });
      }
      return send(res, 200, { plan: "test", status: "active" });
    }

    if (req.method === "GET" && path === "/status") {
      const height = await head();
      return send(res, 200, {
        chain_id: chainId,
        archive_height: height < 0 ? null : height,
      });
    }

    if (req.method === "POST" && path === "/v1/sets") {
      const { kind, values, basedOn, ...rest } = body ?? {};
      if (
        Object.keys(rest).length > 0 ||
        (kind !== "address" && kind !== "topic")
      ) {
        throw new ApiError(400, "invalid_query", "bad set request");
      }
      if (basedOn !== undefined && sets.has(basedOn) === false) {
        throw new ApiError(404, "unknown_set", `unknown set ${basedOn}`);
      }
      const list = hexList(
        values,
        kind === "address" ? "address" : "topic0",
        "values",
      );
      if (list.length > maxSetValues) {
        throw new ApiError(
          400,
          "invalid_query",
          `a set holds at most ${maxSetValues} values, got ${list.length}`,
        );
      }
      const now = Date.now();
      while (uploads.length > 0 && uploads[0]!.at < now - 60_000)
        uploads.shift();
      const recent = uploads.reduce((sum, u) => sum + u.n, 0);
      if (recent + list.length > setValuesPerMinute) {
        return send(
          res,
          429,
          {
            error: {
              code: "set_rate_limited",
              message: "set values per minute",
            },
          },
          { "retry-after": "1" },
        );
      }
      uploads.push({ at: now, n: list.length });
      uploaded += list.length;
      const unique = Array.from(new Set(list)).sort();
      const id = createHash("sha256")
        .update(`${kind}:${unique.join(",")}`)
        .digest("hex")
        .slice(0, 32);
      const created = sets.has(id) === false;
      sets.set(id, { kind, values: new Set(unique) });
      return send(res, 200, { set_id: id, size: unique.length, created });
    }

    if (req.method === "DELETE" && path.startsWith("/v1/sets/")) {
      const id = path.slice("/v1/sets/".length);
      if (sets.delete(id) === false) {
        throw new ApiError(404, "unknown_set", `unknown set ${id}`);
      }
      return send(res, 200, { deleted: true });
    }

    if (req.method === "POST" && path === "/query") {
      if (options.queryDelayMs) {
        await new Promise((r) => setTimeout(r, options.queryDelayMs));
      }
      const out = await query(body!, fault === "behind");
      res.writeHead(200, {
        "content-type": "application/vnd.apache.arrow.stream",
      });
      // Note: A connection cut mid-body: the last stream loses its end-of-stream marker.
      res.end(fault === "truncate" ? out.subarray(0, out.length - 8) : out);
      return;
    }

    send(res, 404, { error: { code: "not_found", message: path } });
  };

  const server: Server = createServer((req, res) => {
    inFlight++;
    maxInFlightSeen = Math.max(maxInFlightSeen, inFlight);
    res.on("close", () => inFlight--);
    if (inFlight > maxInFlight) {
      return send(res, 429, {
        error: {
          code: "too_many_in_flight",
          message: `at most ${maxInFlight} requests of this key in flight`,
        },
      });
    }
    handle(req, res).catch((error) => {
      if (error instanceof ApiError) {
        send(res, error.status, {
          error: { code: error.code, message: error.message },
        });
      } else {
        send(res, 500, { error: { code: "internal", message: String(error) } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setValuesUploaded: () => uploaded,
    evictSets: () => sets.clear(),
    setCount: () => sets.size,
    maxInFlightSeen: () => maxInFlightSeen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
