import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://example.com/story";

describe("static hydration resource and shared reference regressions", () => {
  test("bounds repeated JSON.parse input and keeps independent metadata", () => {
    const payload = JSON.stringify({ filler: "x".repeat(1000) });
    const calls = Array.from({ length: 40 }, () => "JSON.parse(s)").join(",");
    const script = `window.__INITIAL_STATE__ = (s => [${calls}])(${JSON.stringify(payload)}); window.__PRELOADED_STATE__ = JSON.parse(${JSON.stringify(payload)});`;
    const result = parseHtml({
      html: `<script>${script}</script><meta name="author" content="Independent Writer">`,
      pageUrl,
      maxScriptBytes: Buffer.byteLength(script),
    });
    expect(result.author.name).toBe("Independent Writer");
    expect(result.issues.filter(({ message }) => message === "Hydration parsed byte limit exceeded")).toHaveLength(1);
  });

  test("charges parsed nodes and depth while allowing ordinary JSON.parse", () => {
    const parse = (value: unknown, limits: { maxDecodeNodes?: number; maxDecodeDepth?: number } = {}) =>
      parseHtml({
        html: `<script>window.__INITIAL_STATE__ = JSON.parse(${JSON.stringify(JSON.stringify(value))})</script>`,
        pageUrl,
        ...limits,
      });
    expect(parse({ author: { name: "Static Writer" } }).author.name).toBe("Static Writer");
    expect(
      parse(
        Array.from({ length: 100 }, (_, i) => i),
        { maxDecodeNodes: 30 },
      ).issues.some(({ message }) => message === "Hydration traversal limit exceeded"),
    ).toBe(true);
    expect(
      parse({ a: { b: { c: { d: 1 } } } }, { maxDecodeDepth: 4 }).issues.some(
        ({ message }) => message === "Hydration depth limit exceeded",
      ),
    ).toBe(true);
  });

  test("shared Flight authors have the same result regardless of relation order", () => {
    const parse = (relations: string) => {
      const rows = `0:{"story":{${relations}}}\n1:{"name":"Alice","url":"https://example.com/a"}\n2:{"name":"Bob","url":"https://example.com/b"}`;
      return parseHtml({ html: `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`, pageUrl });
    };
    const first = parse('"author":["$1"],"contributors":["$1","$2"]');
    const second = parse('"contributors":["$1","$2"],"author":["$1"]');
    expect(first.authors).toEqual(second.authors);
    expect(first.review.map(({ author }) => author.name).sort()).toEqual(
      second.review.map(({ author }) => author.name).sort(),
    );
    expect(first.review.map(({ author }) => author.name).sort()).toEqual(["Alice", "Bob"]);
  });
});
