import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";

function parseRows(rows: string, options: { maxDecodeNodes?: number; maxDecodeDepth?: number } = {}) {
  return parseHtml({
    html: `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`,
    pageUrl,
    ...options,
  });
}

describe("Flight cyclic reference graphs", () => {
  test("resolves an author after a duplicated DAG ending in a cycle", () => {
    const dag = Array.from({ length: 17 }, (_, i) => {
      const id = (i + 2).toString(16);
      const next = (i + 3).toString(16);
      return `${id}:{"a":"$${next}","b":"$${next}"}`;
    }).join("\n");
    const result = parseRows(
      `0:{"noise":"$2","author":"$1"}\n1:{"name":"Cycle DAG Author"}\n${dag}\n13:{"next":"$14"}\n14:{"next":"$13"}`,
    );
    expect(result.author.name).toBe("Cycle DAG Author");
    expect(result.provenance.some(({ sourcePath }) => sourcePath === "script[0]#flight:1.name")).toBe(true);
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
  });

  test("revisits a depth-truncated cyclic record from a shallower root", () => {
    const rows =
      '0:{"noise":{"nested":{"item":"$2"}}}\n2:{"next":"$3","author":"$1"}\n3:{"next":"$2"}\n1:{"name":"Revisited Cycle Writer"}\n4:{"author":"$2"}';
    const result = parseRows(rows, { maxDecodeDepth: 6 });
    expect(result.author.name).toBe("Revisited Cycle Writer");
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(true);
  });
});
