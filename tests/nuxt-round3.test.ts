import { expect, test } from "bun:test";
import { parseHtml } from "../src/index";

test("bounds repeated EmptyRef decoding by UTF-8 bytes", () => {
  const value = JSON.stringify("中".repeat(200));
  const graph: unknown[] = [Array.from({ length: 10 }, (_, index) => index + 1)];
  for (let index = 0; index < 10; index++) graph.push(["EmptyRef", 11]);
  graph.push(value);
  const result = parseHtml({
    html: `<script id="__NUXT_DATA__">${JSON.stringify(graph)}</script>`,
    pageUrl: "https://example.com/story",
    maxScriptBytes: 3000,
  });
  expect(result.issues.some(({ message }) => message.includes("Nuxt EmptyRef limit"))).toBe(true);
});
