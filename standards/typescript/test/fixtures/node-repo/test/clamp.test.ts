import { describe, expect, it } from "vitest";
import { clamp } from "../src/clamp.ts";

describe("clamp", () => {
  it("returns the value when it is inside the range", () => {
    expect(clamp(5, 0, 10)).toBe(5);
  });

  it("raises a too-small value to the minimum", () => {
    expect(clamp(-3, 0, 10)).toBe(0);
  });

  it("lowers a too-large value to the maximum", () => {
    expect(clamp(42, 0, 10)).toBe(10);
  });

  it("accepts a range of a single point", () => {
    expect(clamp(7, 3, 3)).toBe(3);
  });

  it("rejects an inverted range", () => {
    expect(() => clamp(1, 10, 0)).toThrow("min must not exceed max");
  });
});
