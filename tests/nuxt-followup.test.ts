import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src";

function parse(graph: unknown[], limits: { maxDecodeNodes?: number; maxDecodeDepth?: number } = {}) {
  return parseHtml({
    html: `<script id="__NUXT_DATA__">${JSON.stringify(graph)}</script>`,
    pageUrl: "https://example.com/author/alice",
    ...limits,
  });
}

describe("Nuxt reviver limits", () => {
  test("accepts an inline built-in value inside a custom reviver", () => {
    const result = parse([{ author: 1, d: 2 }, { name: 3 }, ["Ref", ["Date", "2026-01-01T00:00:00.000Z"]], "Alice"]);
    expect(result.author.name).toBe("Alice");
    expect(result.issues).toHaveLength(0);
  });

  test("accepts an inline Ref object and a small cyclic graph", () => {
    const result = parse([{ author: 1, ref: 2 }, { name: 3 }, ["Ref", { self: 2 }], "Alice"]);
    expect(result.author.name).toBe("Alice");
    expect(result.issues).toHaveLength(0);
  });

  test("accepts a small EmptyRef JSON value", () => {
    const result = parse([{ author: 1, extra: 2 }, { name: 3 }, ["EmptyRef", "[1,2]"], "Alice"]);
    expect(result.author.name).toBe("Alice");
    expect(result.issues).toHaveLength(0);
  });

  test("bounds repeated EmptyRef JSON parsing", () => {
    const graph: unknown[] = [Array.from({ length: 40 }, (_, i) => i + 1)];
    for (let i = 0; i < 40; i++) graph.push(["EmptyRef", 41]);
    graph.push(JSON.stringify(Array.from({ length: 40 }, () => 1)));
    const result = parse(graph, { maxDecodeNodes: 100 });
    expect(result.issues.some(({ message }) => message.includes("Nuxt EmptyRef limit"))).toBe(true);
  });

  test("rejects large sparse arrays and deep aliased cycles", () => {
    expect(parse([[-7, 1000000000]], { maxDecodeNodes: 100 }).issues.length).toBeGreaterThan(0);
    const graph: unknown[] = [{ a: 1, shortcut: 9 }];
    for (let i = 1; i <= 9; i++) graph.push({ next: i === 9 ? 1 : i + 1 });
    expect(parse(graph, { maxDecodeDepth: 5 }).issues.length).toBeGreaterThan(0);
  });

  test("preserves rawHydration when a Nuxt 3 Map contains a null-prototype key", () => {
    const graph = [{ meta: 1, author: 3 }, ["Map", 2, 3], ["null", "k", 4], { name: 5 }, "v", "Alice Map"];
    const result = parseHtml({
      html: `<script id="__NUXT_DATA__">${JSON.stringify(graph)}</script>`,
      pageUrl: "https://example.com/author/alice",
      includeRawHydration: true,
    });
    expect(result.author.name).toBe("Alice Map");
    expect(result.rawHydration).toBeDefined();
    expect(JSON.stringify(result.rawHydration)).toContain("Alice Map");
  });

  test("bounds rawHydration on a depth-24 shared-array DAG Map key without exponential expansion", () => {
    const graph: unknown[] = [{ author: 1, m: 2 }, { name: 28 }, ["Map", 3, 28]];
    for (let i = 3; i <= 26; i++) graph.push([i + 1, i + 1]);
    graph.push("x");
    graph.push("Alice DAG");
    graph[2] = ["Map", 3, 28];

    const start = performance.now();
    const result = parseHtml({
      html: `<script id="__NUXT_DATA__">${JSON.stringify(graph)}</script>`,
      pageUrl: "https://example.com/author/alice",
      includeRawHydration: true,
    });
    const elapsedMs = performance.now() - start;
    const serialized = JSON.stringify(result.rawHydration);

    expect(result.author.name).toBe("Alice DAG");
    expect(result.issues).toEqual([]);
    expect(serialized).toContain("[Array]");
    expect(serialized.length).toBeLessThan(10_000);
    expect(elapsedMs).toBeLessThan(500);
  });
});
