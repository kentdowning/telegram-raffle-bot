/**
 * Cryptographically secure random choices.
 *
 * Uses the Web Crypto API (crypto.getRandomValues), which is the
 * cryptographically secure random source available in Cloudflare Workers
 * (the equivalent of Python's `secrets` module).
 */

/** Returns a random integer from 0 up to (but not including) `maxExclusive`. */
export type RandomInt = (maxExclusive: number) => number;

const UINT32_RANGE = 0x1_0000_0000; // 2^32

/**
 * Secure random integer in [0, maxExclusive) without modulo bias.
 * Values from the top, uneven slice of the 32-bit range are thrown away
 * and redrawn ("rejection sampling"), so every result is equally likely.
 */
export const secureRandomInt: RandomInt = (maxExclusive) => {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > UINT32_RANGE) {
    throw new RangeError(`maxExclusive must be an integer from 1 to 2^32, got ${maxExclusive}`);
  }
  const limit = UINT32_RANGE - (UINT32_RANGE % maxExclusive);
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    const value = buffer[0]!;
    if (value < limit) return value % maxExclusive;
  }
};

/**
 * Picks `count` different items at random (a partial Fisher–Yates shuffle).
 * Every item has the same chance, and no item is picked twice.
 */
export function pickDistinct<T>(items: readonly T[], count: number, randomInt: RandomInt = secureRandomInt): T[] {
  if (!Number.isInteger(count) || count < 0) throw new RangeError("count must be a non-negative integer");
  const pool = [...items];
  const n = Math.min(count, pool.length);
  for (let i = 0; i < n; i++) {
    const j = i + randomInt(pool.length - i);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, n);
}
