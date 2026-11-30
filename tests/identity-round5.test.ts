import { expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";
const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const person = (id: string, url = "/authors/alex") => ({
  "@type": "Person",
  "@id": id,
  url,
  name: "Alex Smith",
});

test("nonfragment graph identifiers remain distinct despite a shared profile", () => {
  const result = parseHtml({
    pageUrl,
    html: ld({
      "@type": "NewsArticle",
      url: pageUrl,
      author: [person("https://publisher.example/people/1"), person("https://publisher.example/people/2")],
    }),
  });
  expect(result.author.name).toBe("Unknown Author");
  expect(result.review.length).toBeGreaterThanOrEqual(2);
});

test("many repeated contested graph and profile aliases do not exchange contacts", () => {
  const people = Array.from({ length: 24 }, (_, i) => person(`#person-${i}`));
  const bylines = Array.from(
    { length: 24 },
    (_, i) =>
      `<div class="byline"><a href="/authors/alex">Alex Smith</a><a href="mailto:person${i}@example.com">Email</a></div>`,
  ).join("");
  const result = parseHtml({ pageUrl, html: ld({ "@type": "NewsArticle", url: pageUrl, author: people }) + bylines });
  expect(result.author.name).toBe("Unknown Author");
  expect(
    result.review
      .filter((item) => item.provenance.some((entry) => entry.entity?.includes("#person-")))
      .every((item) => !item.author.email),
  ).toBe(true);
});

test("a second CMS id cannot cross a shared profile and slug", () => {
  const state = {
    props: {
      pageProps: {
        author: { id: 1, slug: "alex", name: "Alex Smith" },
        story: { author: { id: 99, slug: "alex", name: "Alex Smith", email: "other@example.com" } },
      },
    },
  };
  const html =
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script>` +
    ld({ "@type": "NewsArticle", author: { "@type": "Person", name: "Alex Smith", url: "/authors/alex" } });
  const result = parseHtml({ pageUrl, html });
  expect(result.author.id).toBe(1);
  expect(result.author.email).toBeUndefined();
  expect(result.review.some(({ author }) => author.id === 99 && author.email === "other@example.com")).toBe(true);
});
