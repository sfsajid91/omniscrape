import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

function parse(rows: string, options: { maxDecodeDepth?: number; maxDecodeNodes?: number } = {}) {
  return parseHtml({
    html: `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`,
    pageUrl: "https://publisher.example/story",
    ...options,
  });
}

describe("Flight reference regression", () => {
  test("reuses depth-truncated DAG nodes without starving a shallow author", () => {
    const rows = ['0:{"noise":"$2","author":"$1"}', '1:{"name":"Shallow Writer"}'];
    for (let i = 2; i < 42; i++)
      rows.push(`${i.toString(16)}:{"a":"$${(i + 1).toString(16)}","b":"$${(i + 1).toString(16)}"}`);
    rows.push('2a:{"leaf":"end"}');
    const result = parse(rows.join("\n"), { maxDecodeDepth: 40, maxDecodeNodes: 5000 });
    expect(result.author.name).toBe("Shallow Writer");
    expect(result.provenance.some((item) => item.sourcePath === "script[0]#flight:1.name")).toBe(true);
    expect(result.issues.some((issue) => issue.message === "Flight decode limit exceeded")).toBe(true);
  });

  test("does not expose missing references as author names", () => {
    expect(parse('0:{"author":{"name":"$abc"}}').author.name).toBe("Unknown Author");
  });

  test("does not resolve a stale record after a truncated replacement", () => {
    const result = parse('0:{"author":{"name":"$1"}}\n1:"Old Writer"\n1:T100,short');
    expect(result.author.name).toBe("Unknown Author");
    expect(result.issues.some((issue) => issue.message === "Truncated Flight text chunk")).toBe(true);
  });
  test("revisits a truncated record when reached on a shallower path", () => {
    const result = parse('0:{"noise":{"nested":{"item":"$1"}},"author":"$1"}\n1:{"name":"Revisited Writer"}', {
      maxDecodeDepth: 6,
    });
    expect(result.author.name).toBe("Revisited Writer");
  });

  test("handles cycles and small budgets without losing independent sources", () => {
    const cycle = parse('0:{"loop":"$2","author":"$1"}\n1:{"name":"Cycle Writer"}\n2:{"back":"$2"}');
    expect(cycle.author.name).toBe("Cycle Writer");
    const limited = parse('0:{"author":"$1"}\n1:{"name":"Writer"}', { maxDecodeNodes: 2 });
    expect(limited.issues.length).toBeGreaterThan(0);
  });

  test("discards a malformed replacement of a previous record", () => {
    const result = parse('0:{"author":{"name":"$1"}}\n1:"Old Writer"\n1:{broken');
    expect(result.author.name).toBe("Unknown Author");
    expect(result.issues.some((issue) => issue.message === "Malformed Flight record")).toBe(true);
  });
});
