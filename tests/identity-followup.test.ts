import { expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";
const article = (author: unknown[]) =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", url: pageUrl, author })}</script>`;

for (const withIds of [true, false]) {
  test(`keeps distinct fragment coauthors separate (ids: ${withIds})`, () => {
    const authors = [1, 2].map((n) => ({
      "@type": "Person",
      name: `Writer ${n}`,
      email: `writer${n}@example.org`,
      ...(withIds
        ? { "@id": `/authors/team#person-${n}`, url: "/authors/team" }
        : { url: `/authors/team#person-${n}` }),
    }));
    const result = parseHtml({ pageUrl, html: article(authors) });
    expect(result.authors.map(({ name, email }) => [name, email])).toEqual([
      ["Writer 1", "writer1@example.org"],
      ["Writer 2", "writer2@example.org"],
    ]);
  });
}

test("bridges a graph id through a real profile URL to a DOM byline", () => {
  const html =
    article([
      {
        "@type": "Person",
        "@id": "/story#author",
        name: "Alice Reporter",
        url: "/authors/alice#bio",
        email: "alice@example.org",
      },
    ]) + '<div class="byline"><a href="/authors/alice">Alice Reporter</a></div>';
  const result = parseHtml({ pageUrl, html });
  expect(result.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
  expect(result.authors).toHaveLength(1);
});
