import { describe, expect, it } from "vitest";
import { pickDistinct, secureRandomInt } from "../src/random";

describe("secureRandomInt", () => {
  it("stays within range", () => {
    for (let i = 0; i < 2000; i++) {
      const v = secureRandomInt(7);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(7);
      expect(Number.isInteger(v)).toBe(true);
    }
  });

  it("returns 0 when there is only one choice", () => {
    expect(secureRandomInt(1)).toBe(0);
  });

  it("hits every value (rough fairness check)", () => {
    const counts = new Array(5).fill(0);
    for (let i = 0; i < 5000; i++) counts[secureRandomInt(5)]++;
    for (const c of counts) expect(c).toBeGreaterThan(800); // expected ~1000 each
  });

  it("rejects bad input", () => {
    expect(() => secureRandomInt(0)).toThrow(RangeError);
    expect(() => secureRandomInt(2.5)).toThrow(RangeError);
  });
});

describe("pickDistinct", () => {
  it("never picks the same item twice", () => {
    const items = Array.from({ length: 50 }, (_, i) => i);
    for (let round = 0; round < 50; round++) {
      const picked = pickDistinct(items, 10);
      expect(new Set(picked).size).toBe(10);
      for (const p of picked) expect(items).toContain(p);
    }
  });

  it("returns everyone when asked for more than there are", () => {
    expect(pickDistinct([1, 2, 3], 10).sort()).toEqual([1, 2, 3]);
  });

  it("uses the supplied random source", () => {
    // Always choosing index 0 of what's left keeps the original order.
    expect(pickDistinct(["a", "b", "c"], 2, () => 0)).toEqual(["a", "b"]);
  });

  it("does not change the input list", () => {
    const items = [1, 2, 3, 4];
    pickDistinct(items, 4);
    expect(items).toEqual([1, 2, 3, 4]);
  });
});
