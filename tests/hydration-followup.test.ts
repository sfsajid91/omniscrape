import { expect, test } from "bun:test";
import { parseHtml } from "../src/index";

test("matches equivalent profile resource URLs without promoting a different profile", () => {
  const payload = {
    props: {
      pageProps: {
        author: {
          __typename: "AuthorProfileResourceType",
          fullName: "Alice Writer",
          url: "https://example.com/authors/alice",
        },
      },
    },
  };
  const html = `<script id="__NEXT_DATA__">${JSON.stringify(payload)}</script>`;
  const result = parseHtml({ html, pageUrl: "https://www.example.com/authors/alice/?utm_source=x" });
  expect(result.author.name).toBe("Alice Writer");
  const other = parseHtml({ html, pageUrl: "https://example.com/authors/bob" });
  expect(other.author.name).toBe("Unknown Author");
});

test("keeps Flight referenced coauthors in one group with their source paths", () => {
  const rows = `0:{"article":{"authors":["$2","$3"]}}\n2:{"name":"Alice Writer","url":"https://example.com/authors/alice"}\n3:{"name":"Bob Writer","url":"https://example.com/authors/bob"}\n`;
  const result = parseHtml({
    html: `<script>self.__next_f.push([1,${JSON.stringify(rows)}])</script>`,
    pageUrl: "https://example.com/story",
  });
  expect(result.authors.map(({ name }) => name)).toEqual(["Alice Writer", "Bob Writer"]);
  expect(result.provenance.some(({ sourcePath }) => sourcePath.includes("#flight:2.name"))).toBe(true);
  expect(result.provenance.some(({ sourcePath }) => sourcePath.includes("#flight:3.name"))).toBe(true);
});
