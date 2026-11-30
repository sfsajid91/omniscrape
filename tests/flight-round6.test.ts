import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

function parseRows(rows: string, options: { maxDecodeNodes?: number; maxDecodeDepth?: number } = {}) {
  return parseHtml({
    html: `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`,
    pageUrl: "https://publisher.example/story",
    ...options,
  });
}

describe("Flight cycles alongside shared graphs", () => {
  for (const noise of ['{"loop":"$2","dag":"$3"}', '{"dag":"$3","loop":"$2"}', '{"loop":"$0","dag":"$3"}']) {
    test(`preserves the shallow author with ${noise}`, () => {
      const rows = ['0:{"noise":"$2","author":"$1"}', '1:{"name":"Target Author"}', `2:${noise}`];
      for (let i = 3; i <= 0x13; i++) {
        const next = (i + 1).toString(16);
        rows.push(`${i.toString(16)}:{"a":"$${next}","b":"$${next}"}`);
      }
      rows.push('14:{"leaf":"end"}');
      const result = parseRows(rows.join("\n"));
      expect(result.author.name).toBe("Target Author");
      expect(result.provenance.some(({ sourcePath }) => sourcePath === "script[0]#flight:1.name")).toBe(true);
      expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
    });
  }

  test("resolves a shared record that crosses a cycle from a later author path", () => {
    const result = parseRows(
      '0:{"noise":"$2","author":"$3"}\n2:{"child":"$3"}\n3:{"back":"$2","name":"Shared Writer"}',
    );
    expect(result.author.name).toBe("Shared Writer");
    expect(result.provenance.some(({ sourcePath }) => sourcePath === "script[0]#flight:3.name")).toBe(true);
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
  });

  test("continues reporting a genuinely exhausted node budget", () => {
    const result = parseRows(
      '0:{"noise":"$2","author":"$1"}\n1:{"name":"Budget Writer"}\n2:{"loop":"$2","values":[1,2,3,4,5,6,7,8,9]}',
      { maxDecodeNodes: 12 },
    );
    expect(result.issues.some(({ message }) => message.includes("limit exceeded"))).toBe(true);
  });
});
