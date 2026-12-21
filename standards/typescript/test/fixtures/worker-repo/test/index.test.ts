import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("greets the world by default", async () => {
  const response = await SELF.fetch("https://example.com/");
  expect(await response.text()).toBe("Hello, world");
});

it("greets a named visitor", async () => {
  const response = await SELF.fetch("https://example.com/?name=Ada");
  expect(await response.text()).toBe("Hello, Ada");
});

it("treats an empty name as no name", async () => {
  const response = await SELF.fetch("https://example.com/?name=");
  expect(await response.text()).toBe("Hello, world");
});
