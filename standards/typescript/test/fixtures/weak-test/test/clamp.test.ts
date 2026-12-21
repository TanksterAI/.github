import { expect, it } from "vitest";
import { clamp } from "../src/clamp.ts";

it("returns the value when it is inside the range", () => {
  expect(clamp(5, 0, 10)).toBe(5);
});
