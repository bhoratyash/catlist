"use strict";

/**
 * Run `fn` over `items` with at most `limit` in-flight operations.
 * Results preserve the original item order.
 */
async function runWithConcurrency(items, limit, fn) {
  const list = Array.from(items || []);
  const max = Math.max(1, Math.floor(Number(limit)) || 1);
  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < list.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(list[index], index);
    }
  }

  const workers = Array.from(
    { length: Math.min(max, list.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

module.exports = { runWithConcurrency };
