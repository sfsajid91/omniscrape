import { describe, expect, test } from "bun:test";
import { parse } from "acorn";
import { parseHTML } from "linkedom";
import { createPageContext, DEFAULT_LIMITS } from "../src/core/context";
import { parseFlightRecords } from "../src/extractors/hydration/flight";
import type { AstNode } from "../src/extractors/hydration/static-eval";
import { parseHtml } from "../src/index";

describe("Flight shared cyclic graphs", () => {
  test("revisits a shared record when a new reachable ancestor is active", () => {
    const rows = '0:{"first":"$2","second":"$3"}\n2:{"shared":"$4"}\n3:{"shared":"$4"}\n4:{"root":"$0","next":"$3"}';
    const text = `self.__next_f.push([1,${JSON.stringify(rows)}])`;
    const { document } = parseHTML("");
    const context = createPageContext(document, "", "https://publisher.example/story", DEFAULT_LIMITS);
    const program = parse(text, { ecmaVersion: "latest" }) as unknown as AstNode;
    const output = parseFlightRecords(
      [{ text, path: "script[0]" }],
      context,
      new Map([["script[0]", { program }]]),
      new Map(),
    );
    const root = output[0]!.value as { first: { shared: { next: unknown } }; second: { shared: { next: unknown } } };
    expect(root.second.shared.next).toBe(root.second);
    expect(root.first.shared).not.toBe(root.second.shared);
    expect(root.first.shared.next).not.toBe(root.second);
    expect(output[0]!.origins.get(root.first.shared)).toBe("script[0]#flight:4");
    expect(output[0]!.origins.get(root.second.shared)).toBe("script[0]#flight:4");
  });

  test("recovers an author after a branching cyclic graph", () => {
    const rows = ['0:{"noise":"$2","author":"$1"}', '1:{"name":"Target Author"}'];
    for (let i = 2; i < 26; i++) {
      rows.push(
        `${i.toString(16)}:${JSON.stringify({ a: `$${(i + 1).toString(16)}`, b: `$${(i + 2).toString(16)}` })}`,
      );
    }
    rows.push('1a:{"back":"$0"}', '1b:{"back":"$0"}');
    const result = parseHtml({
      html: `<script>self.__next_f.push([1,${JSON.stringify(rows.join("\n"))}])</script>`,
      pageUrl: "https://publisher.example/story",
    });
    expect(result.author.name).toBe("Target Author");
    expect(result.provenance.some((item) => item.sourcePath === "script[0]#flight:1.name")).toBe(true);
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
  });

  test("recovers an author after a long cyclic chain within its node budget", () => {
    const rows: string[] = [];
    for (let i = 0; i < 120; i++) {
      rows.push(
        `${i.toString(16)}:${JSON.stringify(i === 0 ? { next: "$1", author: "$fff" } : { next: `$${(i + 1).toString(16)}` })}`,
      );
    }
    rows.push('78:{"back":"$0"}', 'fff:{"name":"Target Author"}');
    const result = parseHtml({
      html: `<script>self.__next_f.push([1,${JSON.stringify(rows.join("\n"))}])</script>`,
      pageUrl: "https://publisher.example/story",
      maxDecodeDepth: 300,
      maxDecodeNodes: 5000,
    });
    expect(result.author.name).toBe("Target Author");
    expect(result.provenance.some((item) => item.sourcePath === "script[0]#flight:fff.name")).toBe(true);
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
  });
});
