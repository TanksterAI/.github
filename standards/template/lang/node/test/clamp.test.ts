import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { clamp } from "../src/clamp.ts";

test("a value outside the range moves to the nearest end", () => {
  expect(clamp(-3, 0, 10)).toBe(0);
  expect(clamp(42, 0, 10)).toBe(10);
});

test("an inverted range is rejected", () => {
  expect(() => clamp(1, 10, 0)).toThrow("min must not exceed max");
});

test.prop([fc.integer(), fc.nat(), fc.nat()])(
  "a value inside the range is unchanged",
  (min, below, above) => {
    expect(clamp(min + below, min, min + below + above)).toBe(min + below);
  },
);
