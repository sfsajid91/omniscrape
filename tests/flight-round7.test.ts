import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

describe("Flight cyclic shared graphs", () => {
  for (const back of ["$2", "$3", "$0"]) {
    for (const authorFirst of [false, true]) {
      test(`retains the author with backedge ${back} and author first ${authorFirst}`, () => {
        const root = authorFirst ? { author: "$1", noise: "$2" } : { noise: "$2", author: "$1" };
        const rows = [`0:${JSON.stringify(root)}`, '1:{"name":"Target Author"}', '2:{"dag":"$3"}'];
        for (let i = 3; i < 0x14; i++) {
          const next = `$${(i + 1).toString(16)}`;
          rows.push(`${i.toString(16)}:${JSON.stringify({ a: next, b: next })}`);
        }
        rows.push(`14:${JSON.stringify({ back })}`);
        const result = parseHtml({
          html: `<script>self.__next_f.push([1,${JSON.stringify(rows.join("\n"))}])</script>`,
          pageUrl: "https://publisher.example/story",
        });
        expect(result.author.name).toBe("Target Author");
        expect(result.provenance.some((item) => item.sourcePath === "script[0]#flight:1.name")).toBe(true);
        expect(result.issues.some(({ message }) => message === "Flight decode limit exceeded")).toBe(false);
      });
    }
  }
});
