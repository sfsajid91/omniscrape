import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";
const flight = (rows: string) => `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`;

describe("Flight shared graph resolution", () => {
  test("resolves a shallow author after a staggered shared DAG", () => {
    const pad = Array.from({ length: 65 }, (_, k) => `"p${k}":${k}`).join(",");
    const rows = ['0:{"noise":"$2","author":"$1"}', '1:{"name":"Shallow Writer"}'];
    for (let i = 2; i < 42; i++) {
      const next = `$${(i + 1).toString(16)}`;
      rows.push(`${i.toString(16)}:{"a":"${next}","b":["${next}"],${pad}}`);
    }
    rows.push('2a:{"leaf":"end"}');
    const result = parseHtml({ html: flight(rows.join("\n")), pageUrl });
    expect(result.author.name).toBe("Shallow Writer");
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
    expect(result.provenance.some(({ sourcePath }) => sourcePath === "script[0]#flight:1.name")).toBe(true);
  });

  test("revisits a depth-truncated reference through a shallower path", () => {
    const rows = '0:{"noise":{"nested":{"nested":"$1"}},"author":"$1"}\n1:{"name":"Revisited Writer"}';
    const result = parseHtml({ html: flight(rows), pageUrl, maxDecodeDepth: 4 });
    expect(result.author.name).toBe("Revisited Writer");
    expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(true);
  });

  test("retains depth limits and handles cycles", () => {
    const rows = '0:{"noise":"$2","author":"$1"}\n1:{"name":"Cycle Writer"}\n2:{"next":"$3"}\n3:{"next":"$2"}';
    const result = parseHtml({ html: flight(rows), pageUrl, maxDecodeDepth: 8 });
    expect(result.author.name).toBe("Cycle Writer");
    const deep = parseHtml({
      html: flight('0:{"author":{"nested":{"nested":{"name":"Too Deep"}}}}'),
      pageUrl,
      maxDecodeDepth: 3,
    });
    expect(deep.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(true);
  });
});
