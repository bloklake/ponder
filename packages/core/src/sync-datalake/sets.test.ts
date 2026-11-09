import { expect, test } from "vitest";
import type { Filter } from "@/internal/types.js";
import { childChunks, filterSegment } from "./index.js";

const limits = { literalAddresses: 1_000, maxSetAddresses: 64_000 };

test("childChunks: literal list only below the literal limit", () => {
  expect(childChunks(0, limits)).toEqual({ chunks: [], literalStart: 0 });
  expect(childChunks(999, limits)).toEqual({ chunks: [], literalStart: 0 });
  expect(childChunks(1_000, limits)).toEqual({
    chunks: [{ start: 0, size: 1_000 }],
    literalStart: 1_000,
  });
});

test("childChunks: full chunks, then halving sizes, then the literal rest", () => {
  const { chunks, literalStart } = childChunks(82_500, limits);
  expect(chunks).toEqual([
    { start: 0, size: 64_000 },
    { start: 64_000, size: 16_000 },
    { start: 80_000, size: 2_000 },
  ]);
  expect(literalStart).toBe(82_000);
});

test("childChunks: every chunk fits a set, the literal rest stays small", () => {
  for (const n of [1, 1_500, 7_999, 64_001, 250_123, 1_000_000]) {
    const { chunks, literalStart } = childChunks(n, limits);
    let next = 0;
    for (const { start, size } of chunks) {
      expect(start).toBe(next);
      expect(size).toBeLessThanOrEqual(limits.maxSetAddresses);
      expect(size).toBeGreaterThanOrEqual(limits.literalAddresses);
      next += size;
    }
    expect(literalStart).toBe(next);
    expect(n - literalStart).toBeLessThan(limits.literalAddresses);
  }
});

test("childChunks: growing reuses earlier chunks, so each child is uploaded a few times", () => {
  // Note: Children discovered 100 at a time up to 300k; count the values in new chunks.
  const seen = new Set<string>();
  let uploaded = 0;
  for (let n = 100; n <= 300_000; n += 100) {
    for (const { start, size } of childChunks(n, limits).chunks) {
      const key = `${start}:${size}`;
      if (seen.has(key) === false) {
        seen.add(key);
        uploaded += size;
      }
    }
  }
  // Note: Re-registering one set of every child at each step would upload ~450M values.
  expect(uploaded / 300_000).toBeLessThan(7);
  // Note: Chunks alive at the end: a few, not one per step.
  expect(childChunks(300_000, limits).chunks.length).toBeLessThan(16);
});

const f = (fromBlock?: number, toBlock?: number) =>
  ({ type: "log", fromBlock, toBlock }) as unknown as Filter;

test("filterSegment: a request ends where the set of filters changes", () => {
  const a = f(0, undefined);
  const b = f(100, 200);
  const c = f(150, undefined);

  // Note: Before b starts, only a; the segment ends at 99.
  expect(filterSegment([a, b, c], 0, 1_000)).toEqual({
    toBlock: 99,
    activeFilters: [a],
  });
  expect(filterSegment([a, b, c], 100, 1_000)).toEqual({
    toBlock: 149,
    activeFilters: [a, b],
  });
  // Note: b ends at 200.
  expect(filterSegment([a, b, c], 150, 1_000)).toEqual({
    toBlock: 200,
    activeFilters: [a, b, c],
  });
  expect(filterSegment([a, b, c], 201, 1_000)).toEqual({
    toBlock: 1_000,
    activeFilters: [a, c],
  });
});

test("filterSegment: blocks before every filter need no request", () => {
  const late = f(5_000, 6_000);
  expect(filterSegment([late], 0, 10_000)).toEqual({
    toBlock: 4_999,
    activeFilters: [],
  });
  expect(filterSegment([late], 6_001, 10_000)).toEqual({
    toBlock: 10_000,
    activeFilters: [],
  });
});
