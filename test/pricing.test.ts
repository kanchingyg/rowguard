import { describe, expect, test } from "bun:test";
import {
  estUsd,
  projectRowsAtScale,
  USD_PER_MILLION_ROWS_READ,
} from "../src/pricing.ts";

describe("estUsd", () => {
  test("parametric marginal rate", () => {
    expect(estUsd(1_000_000)).toBe(USD_PER_MILLION_ROWS_READ);
    expect(estUsd(0)).toBe(0);
  });

  test("beyondIncluded subtracts allowance", () => {
    expect(estUsd(100, { beyondIncluded: true, includedRows: 50 })).toBe(
      (50 / 1_000_000) * USD_PER_MILLION_ROWS_READ,
    );
  });

  test("projectRowsAtScale", () => {
    expect(projectRowsAtScale(1000, 1000)).toBe(1_000_000);
  });

  // #15 — reject NaN / Infinity.
  test("rejects non-finite inputs", () => {
    expect(() => estUsd(Number.NaN)).toThrow(/finite/);
    expect(() => estUsd(Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(() => projectRowsAtScale(1, Number.NaN)).toThrow(/finite/);
  });
});
