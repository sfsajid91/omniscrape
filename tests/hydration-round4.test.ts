import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://example.com/story";
const script = (content: string) => `<script>${content}</script>`;

describe("hydration source isolation", () => {
  test("shared Flight authors retain each conflicting byline context in either order", () => {
    for (const body of [
      '"meta":{"author":["$1"]},"byline":{"author":["$1","$2"]}',
      '"byline":{"author":["$1","$2"]},"meta":{"author":["$1"]}',
    ]) {
      const rows = `0:{"story":{${body}}}\n1:{"name":"Alice","url":"https://example.com/a"}\n2:{"name":"Bob","url":"https://example.com/b"}`;
      const result = parseHtml({ html: script(`self.__next_f.push([1,${JSON.stringify(rows)}])`), pageUrl });
      expect(result.authors).toEqual([]);
      expect(result.review.map((entry) => entry.author.name).sort()).toEqual(["Alice", "Bob"]);
    }
  });

  test("a node-limited JSON.parse does not suppress NEXT_DATA in either script order", () => {
    const next = `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { author: { name: "Next Writer" } } } })}</script>`;
    const bad = script(
      `window.__INITIAL_STATE__ = JSON.parse(${JSON.stringify(JSON.stringify(Array.from({ length: 100 }, (_, i) => i)))});`,
    );
    for (const html of [next + bad, bad + next]) {
      const result = parseHtml({ html, pageUrl, maxDecodeNodes: 40 });
      expect(result.author.name).toBe("Next Writer");
      expect(result.issues.some((issue) => issue.message.includes("limit exceeded"))).toBe(true);
    }
  });

  test("a byte-limited JSON.parse does not suppress static scripts in either order", () => {
    const payload = JSON.stringify({ filler: "x".repeat(1000) });
    const calls = Array.from({ length: 40 }, () => "JSON.parse(s)").join(",");
    const oversized = `window.__INITIAL_STATE__ = (s => [${calls}])(${JSON.stringify(payload)});`;
    const plain = script('window.__NUXT__ = { author: { name: "Plain Static Writer" } };');
    for (const html of [script(oversized) + plain, plain + script(oversized)]) {
      const result = parseHtml({ html, pageUrl, maxScriptBytes: Buffer.byteLength(oversized) });
      expect(result.author.name).toBe("Plain Static Writer");
      expect(result.issues.some((issue) => issue.message.includes("parsed byte limit"))).toBe(true);
    }
  });

  test("charges failed JSON.parse initializers cumulatively without blocking simple sources", () => {
    const payload = JSON.stringify(Array.from({ length: 30 }, (_, index) => index));
    const bad = script(`window.__INITIAL_STATE__ = JSON.parse(${JSON.stringify(payload)});`);
    const good = script('window.__NUXT__ = { author: { name: "Later Writer" } };');
    const result = parseHtml({ html: bad.repeat(5) + good, pageUrl, maxScriptBytes: 200, maxDecodeNodes: 20 });
    expect(result.author.name).toBe("Later Writer");
    expect(result.issues.some(({ message }) => message.includes("parsed byte limit"))).toBe(true);
  });
});
