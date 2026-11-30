import { expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";
const script = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

test("distinct graph identities sharing a DOM profile do not share attributes", () => {
  const html =
    script({
      "@type": "NewsArticle",
      url: pageUrl,
      author: [
        { "@type": "Person", "@id": "#p1", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
        { "@type": "Person", "@id": "#p2", name: "Alex Smith", url: "/authors/alex", jobTitle: "Editor" },
      ],
    }) + `<div class="byline"><a href="/authors/alex">Alex Smith</a></div>`;
  const result = parseHtml({ html, pageUrl });
  expect(result.authors.some((author) => author.email && author.designation)).toBe(false);
  expect(result.author.name).toBe("Unknown Author");
  const graphReview = result.review.filter(({ provenance }) => provenance.some(({ source }) => source === "json-ld"));
  expect(graphReview.map(({ author }) => [author.email, author.designation])).toEqual([
    ["alex@example.org", undefined],
    [undefined, "Editor"],
  ]);
  expect(graphReview.map(({ provenance }) => provenance.find((item) => item.source === "json-ld")?.entity)).toEqual([
    `${pageUrl}#p1`,
    `${pageUrl}#p2`,
  ]);
});

test("does not lend a shared DOM profile contact to either graph identity", () => {
  const people = [1, 2].map((number) => ({
    "@type": "Person",
    "@id": `/authors/team#p${number}`,
    url: "/authors/team",
    name: `Person ${number}`,
  }));
  const html =
    script({ "@type": "Article", author: people }) +
    `<div class="byline"><a href="/authors/team">Person 1</a><a href="mailto:secret@example.com">Email</a></div>`;
  const result = parseHtml({ html, pageUrl });
  expect(result.authors.every((author) => author.email !== "secret@example.com")).toBe(true);
  expect(
    result.review
      .filter(({ provenance }) => provenance.some(({ source }) => source === "json-ld"))
      .every(({ author }) => author.email !== "secret@example.com"),
  ).toBe(true);
});

test("graph identities agree with DOM coauthor profile aliases and retain graph provenance", () => {
  const html =
    script({
      "@type": "NewsArticle",
      url: pageUrl,
      author: [
        {
          "@type": "Person",
          "@id": "#alice",
          name: "Alice Reporter",
          url: "/authors/alice",
          email: "alice@example.org",
        },
        { "@type": "Person", "@id": "#bob", name: "Bob Writer", url: "/authors/bob" },
      ],
    }) +
    `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/bob">Bob Writer</a></div>`;
  const result = parseHtml({ html, pageUrl });
  expect(result.authors.map((author) => author.name)).toEqual(["Alice Reporter", "Bob Writer"]);
  expect(
    result.provenance.some((item) => item.field === "authors[0].email" && item.entity === `${pageUrl}#alice`),
  ).toBe(true);
});

test("different coauthor aliases do not agree", () => {
  const html =
    script({
      "@type": "NewsArticle",
      url: pageUrl,
      author: [
        { "@type": "Person", "@id": "#alice", name: "Alice Reporter", url: "/authors/alice" },
        { "@type": "Person", "@id": "#bob", name: "Bob Writer", url: "/authors/bob" },
      ],
    }) +
    `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/other">Bob Writer</a></div>`;
  expect(parseHtml({ html, pageUrl }).authors).toEqual([]);
});

test.each([
  ["publisher profile", "https://publisher.example/author/a-ahmed", true],
  ["external profile", "https://other.example/author/a-ahmed", false],
])("CMS slug bridge respects the namespace for a graph ID with %s", (_label, url, matches) => {
  const html =
    `<script id="static-page">${JSON.stringify({ qt: { data: { author: { id: 2345930, slug: "a-ahmed", name: "A Ahmed" } } } })}</script>` +
    script({ "@type": "ProfilePage", mainEntity: { "@type": "Person", "@id": "#person", name: "A Ahmed", url } });
  const result = parseHtml({ html, pageUrl: "https://publisher.example/author/a-ahmed" });
  if (matches) {
    expect(result.author).toMatchObject({ name: "A Ahmed", id: 2345930 });
    expect(result.provenance.some((item) => item.entity === "https://publisher.example/author/a-ahmed#person")).toBe(
      true,
    );
  } else {
    expect(result.author.id).toBeUndefined();
  }
});
