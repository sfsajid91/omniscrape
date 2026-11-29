import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://publisher.example/story";
const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const person = (id: string, url: string, extra = {}) => ({
  "@type": "Person",
  "@id": id,
  name: "Alex Smith",
  url,
  ...extra,
});
const cms = (extra = {}) =>
  `<script id="static-page">${JSON.stringify({ qt: { data: { story: { authors: [{ id: 42, slug: "alex", name: "Alex Smith", ...extra }] } } } })}</script>`;
const article = (author: unknown) => ({ "@type": "NewsArticle", url: pageUrl, author });
const parse = (html: string) => parseHtml({ html, pageUrl });

describe("identity alias ambiguity", () => {
  test("URL anchor cannot join distinct graph identities", () => {
    const hydration = `<script>window.__INITIAL_STATE__ = ${JSON.stringify({ story: { author: { name: "Alex Smith", url: "/authors/alex" } } })};</script>`;
    const result = parse(hydration + ld(article([person("#p1", "/authors/alex"), person("#p2", "/authors/alex")])));
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toHaveLength(0);
  });

  test("review keeps a shared URL's contact separate from graph entities", () => {
    const result = parse(
      ld([
        { "@type": "ProfilePage", mainEntity: person("#p1", "/authors/alex") },
        article(person("#p2", "/authors/alex", { jobTitle: "Editor" })),
      ]) +
        '<div class="byline"><a href="/authors/alex">Alex Smith</a><a href="mailto:secret@example.com">Email</a></div>',
    );
    expect(result.review.find((item) => item.author.designation === "Editor")?.author.email).toBeUndefined();
    expect(result.review.some((item) => item.author.email === "secret@example.com")).toBe(true);
  });

  test("CMS slug cannot bridge distinct profile URLs or graph IDs", () => {
    const result = parse(
      cms({ email: "cms@example.org" }) +
        ld([
          { "@type": "ProfilePage", mainEntity: person("#p1", "/authors/alex") },
          article(person("#p2", "/author/alex")),
        ]),
    );
    expect(result.author.email).toBeUndefined();
    expect(result.author.id).toBeUndefined();
    const byline = parse(
      cms() +
        ld(article(person("#p1", "/authors/alex"))) +
        '<div class="byline"><a href="/author/alex">Alex Smith</a><a href="mailto:other@example.org">Email</a></div>',
    );
    expect(byline.author.email).toBeUndefined();
  });

  test("one CMS identity can bridge one profile", () => {
    const result = parse(cms({ email: "cms@example.org" }) + ld(article(person("#p1", "/authors/alex"))));
    expect(result.author.id).toBe(42);
    expect(result.author.email).toBe("cms@example.org");
  });

  test("coauthor groups with different graph identities cannot agree through URL aliases", () => {
    const names = ["Alice Reporter", "Bob Writer"];
    const hydration = `<script>window.__INITIAL_STATE__ = ${JSON.stringify({ story: { authors: names.map((name, i) => ({ name, url: `/authors/${i}` })) } })};</script>`;
    const group = (prefix: string) =>
      names.map((name, i) => ({ "@type": "Person", "@id": `#${prefix}${i}`, name, url: `/authors/${i}` }));
    expect(parse(hydration + ld(article(group("a"))) + ld(article(group("b")))).authors).toHaveLength(0);
  });
});
