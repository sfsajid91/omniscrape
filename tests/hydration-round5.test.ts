import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { createPageContext, DEFAULT_LIMITS } from "../src/core/context";
import { extractHydrationData } from "../src/extractors/hydration";
import { parseHtml } from "../src/index";

const pageUrl = "https://example.com/story";
const script = (value: string) => `<script>${value}</script>`;
const next = (value: unknown) =>
  `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: value } })}</script>`;

describe("hydration aggregate budgets", () => {
  test("bounds repeated failed static evaluations and preserves independent JSON", () => {
    const bad = script(`window.__INITIAL_STATE__ = [${Array(60).fill("0").join(",")}];`);
    const result = parseHtml({
      html: bad.repeat(40) + next({ author: { name: "Next Writer" } }),
      pageUrl,
      maxDecodeNodes: 20,
    });
    expect(result.author.name).toBe("Next Writer");
    expect(result.issues.filter(({ message }) => message.includes("aggregate evaluation limit"))).toHaveLength(1);
    expect(
      result.issues.filter(({ message }) => message === "Hydration traversal limit exceeded").length,
    ).toBeLessThanOrEqual(8);
  });

  test("successful static evaluation and NEXT_DATA traversal have independent budgets in either order", () => {
    const large = script(`window.__INITIAL_STATE__ = { filler: [${Array(25).fill("0").join(",")}] };`);
    const author = next({ author: { name: "Next Writer" } });
    for (const html of [large + author, author + large]) {
      const result = parseHtml({ html, pageUrl, maxDecodeNodes: 35 });
      expect(result.author.name).toBe("Next Writer");
    }
  });

  test("a large NEXT_DATA source does not exhaust a Nuxt source's traversal", () => {
    const html =
      next({ filler: Array.from({ length: 100 }, () => ({})) }) +
      script('window.__NUXT__ = { author: { name: "Nuxt Writer" } };');
    const result = parseHtml({ html, pageUrl, maxDecodeNodes: 20 });
    expect(result.author.name).toBe("Nuxt Writer");
    expect(result.issues.some(({ message }) => message.includes("traversal limit"))).toBe(true);
  });
  test("deduplicates repeated Flight members within each relation while retaining distinct groups", () => {
    for (const body of [
      '"first":{"authors":["$1","$1","$2"]},"second":{"authors":["$1"]}',
      '"second":{"authors":["$1"]},"first":{"authors":["$1","$1","$2"]}',
    ]) {
      const rows = `0:{"story":{${body}}}\n1:{"name":"Alice","url":"https://example.com/a"}\n2:{"name":"Bob","url":"https://example.com/b"}`;
      const html = script(`self.__next_f.push([1,${JSON.stringify(rows)}])`);
      const { document } = parseHTML(html);
      const result = extractHydrationData(
        createPageContext(document as unknown as Document, html, pageUrl, DEFAULT_LIMITS),
      );
      const alice = result.authors.filter(({ profile }) => profile.name === "Alice");
      expect(alice).toHaveLength(2);
      expect(new Set(alice.flatMap(({ authorshipGroups }) => authorshipGroups ?? [])).size).toBe(2);
      expect(alice.every(({ evidence }) => evidence.name?.sourcePath === "script[0]#flight:1.name")).toBe(true);
    }
  });

  test("deduplicates a repeated Flight author at the root", () => {
    const rows = `0:{"authors":[${Array(100).fill('"$1"').join(",")}]}\n1:{"name":"Alice","url":"https://example.com/a"}`;
    const html = script(`self.__next_f.push([1,${JSON.stringify(rows)}])`);
    const { document } = parseHTML(html);
    const result = extractHydrationData(
      createPageContext(document as unknown as Document, html, pageUrl, DEFAULT_LIMITS),
    );
    expect(result.authors.filter(({ profile }) => profile.name === "Alice")).toHaveLength(1);
  });

  test("keeps primary Flight authors when an excluded path shares their record", () => {
    const roots = [
      `{"story":{"authors":"$2"},"relatedStories":[{"authors":"$2"}]}`,
      `{"relatedStories":[{"authors":"$2"}],"story":{"authors":"$2"}}`,
      `{"story":{"authors":"$2"},"user":{"authors":"$2"}}`,
      `{"article":"$4","blog":"$4"}`,
    ];
    for (const root of roots) {
      const rows = `0:${root}\n1:{"name":"Alice Writer","url":"https://example.com/authors/alice"}\n2:["$1"]${root.includes("$4") ? '\n4:{"authors":"$2"}' : ""}`;
      const result = parseHtml({ html: script(`self.__next_f.push([1,${JSON.stringify(rows)}])`), pageUrl });
      expect(result.author.name).toBe("Alice Writer");
    }
  });
});
