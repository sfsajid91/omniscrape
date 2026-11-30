import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

function run(rows: string[], maxDecodeNodes: number, maxDecodeDepth = 100) {
  return parseHtml({
    html: `<script>self.__next_f.push([1,${JSON.stringify(rows.join("\n"))}])</script>`,
    pageUrl: "https://publisher.example/story",
    maxDecodeNodes,
    maxDecodeDepth,
  });
}

describe("Flight bounded shared graphs", () => {
  test("reuses a shared non-leaf record without repeatedly scanning its frontier", () => {
    const rows = [
      `0:${JSON.stringify({ related: Array(400).fill("$2"), author: "$1" })}`,
      '1:{"name":"Jane Reporter"}',
      `2:${JSON.stringify({ badges: Array(150).fill("$3") })}`,
      '3:{"label":"badge"}',
    ];
    const result = run(rows, 4000);
    expect(result.author.name).toBe("Jane Reporter");
    expect(result.provenance.some((item) => item.sourcePath === "script[0]#flight:1.name")).toBe(true);
  });

  test("keeps acyclic memoization when an unrelated reference scan overflows", () => {
    const rows = [
      `fff:${JSON.stringify(Array(1000).fill("noise"))}`,
      '0:{"noise":"$2","author":"$1","junk":"$fff"}',
      '1:{"name":"Jane Reporter"}',
    ];
    for (let i = 2; i < 22; i++) {
      rows.push(`${i.toString(16)}:{"a":"$${(i + 1).toString(16)}","b":"$${(i + 1).toString(16)}"}`);
    }
    rows.push('16:{"value":"end"}');
    const result = run(rows, 500);
    expect(result.issues.some((issue) => issue.message === "Flight reference scan limit exceeded")).toBe(true);
    expect(result.author.name).toBe("Jane Reporter");
  });

  test("does not scan the frontier of a reference beyond the depth limit", () => {
    const rows = ['0:{"noise":"$2","author":"$1"}', '1:{"name":"Jane Reporter"}'];
    for (let i = 2; i < 50; i++) {
      rows.push(`${i.toString(16)}:{"next":"$${(i + 1).toString(16)}","again":"$${(i + 1).toString(16)}"}`);
    }
    rows.push('32:{"back":"$0"}');
    const result = run(rows, 700, 8);
    expect(result.author.name).toBe("Jane Reporter");
    expect(result.issues.some((issue) => issue.message === "Flight decode limit exceeded")).toBe(true);
  });

  test("skips acyclic subtrees during frontier scans of shared cyclic records", () => {
    const tags = Array.from({ length: 120 }, (_, i) => `$${(0x100 + i).toString(16)}`);
    const rows = [
      `0:${JSON.stringify({ related: Array(200).fill("$2"), author: "$1" })}`,
      '1:{"name":"Jane Reporter"}',
      `2:${JSON.stringify({ self: "$2", tags })}`,
      ...Array.from({ length: 120 }, (_, i) => `${(0x100 + i).toString(16)}:${JSON.stringify({ label: `tag-${i}` })}`),
    ];
    const result = run(rows, 2000);
    expect(result.author.name).toBe("Jane Reporter");
    expect(result.issues).toEqual([]);
  });
});
