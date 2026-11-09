import { expect, test } from "vitest";
import { createCommitPipeline } from "./pipeline.js";

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test("createCommitPipeline() runs jobs one at a time, in order", async () => {
  const pipeline = createCommitPipeline();
  const order: string[] = [];
  const first = deferred();
  let running = 0;
  let maxRunning = 0;
  const job = (name: string, wait?: Promise<void>) => async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    order.push(`start ${name}`);
    await wait;
    order.push(`end ${name}`);
    running--;
  };

  pipeline.enqueue(job("a", first.promise));
  pipeline.enqueue(job("b"));
  pipeline.enqueue(job("c"));
  expect(pipeline.size()).toBe(3);

  await new Promise(setImmediate);
  expect(order).toEqual(["start a"]);

  first.resolve();
  await pipeline.drain();
  expect(order).toEqual([
    "start a",
    "end a",
    "start b",
    "end b",
    "start c",
    "end c",
  ]);
  expect(maxRunning).toBe(1);
  expect(pipeline.size()).toBe(0);
});

test("createCommitPipeline() waitForDepth() returns once at most `depth` jobs remain", async () => {
  const pipeline = createCommitPipeline();
  const jobs = [deferred(), deferred(), deferred()];
  for (const job of jobs) pipeline.enqueue(() => job.promise);

  let returned = false;
  const wait = pipeline.waitForDepth(1).then(() => {
    returned = true;
  });
  await new Promise(setImmediate);
  expect(returned).toBe(false);

  jobs[0]!.resolve();
  await new Promise(setImmediate);
  expect(returned).toBe(false);

  jobs[1]!.resolve();
  await wait;
  expect(returned).toBe(true);
  expect(pipeline.size()).toBe(1);

  jobs[2]!.resolve();
  await pipeline.drain();
});

test("createCommitPipeline() a failed job skips later jobs and is thrown by drain and waitForDepth", async () => {
  const pipeline = createCommitPipeline();
  const ran: string[] = [];
  const error = new Error("commit failed");

  pipeline.enqueue(async () => {
    ran.push("a");
  });
  pipeline.enqueue(async () => {
    ran.push("b");
    throw error;
  });
  pipeline.enqueue(async () => {
    ran.push("c");
  });

  await expect(pipeline.drain()).rejects.toBe(error);
  expect(ran).toEqual(["a", "b"]);
  await expect(pipeline.waitForDepth(0)).rejects.toBe(error);

  // Note: The pipeline stays poisoned: a job queued afterwards never runs.
  pipeline.enqueue(async () => {
    ran.push("d");
  });
  await expect(pipeline.drain()).rejects.toBe(error);
  expect(ran).toEqual(["a", "b"]);
});

test("createCommitPipeline() drain() on an empty pipeline resolves", async () => {
  const pipeline = createCommitPipeline();
  await pipeline.drain();
  await pipeline.waitForDepth(0);
  expect(pipeline.size()).toBe(0);
});
