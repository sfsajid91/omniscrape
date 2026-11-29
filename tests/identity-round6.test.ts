import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://www.publisher.example/story";
const cms = (authors: object[]) =>
  `<script id="static-page">${JSON.stringify({ qt: { data: { story: { authors } } } })}</script>`;
const ld = (author: object) =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", url: pageUrl, author })}</script>`;
const person = { "@type": "Person", "@id": "#person", name: "Alex Smith", url: "/authors/alex" };
const parse = (html: string) => parseHtml({ html, pageUrl });

describe("identity index regressions", () => {
  test.each([42, "42/"])("bridges a www publisher CMS id %s to its profile", (id) => {
    const result = parse(cms([{ id, slug: "alex", name: "Alex Smith", email: "alex@example.org" }]) + ld(person));
    expect(result.author.name).toBe("Alex Smith");
    expect(result.author.email).toBe("alex@example.org");
  });

  test("contested CMS ids do not join through one profile", () => {
    const result = parse(
      cms([
        { id: 1, slug: "alex", name: "Alex Smith", email: "one@example.org" },
        { id: 2, slug: "alex", name: "Alex Smith", email: "two@example.org" },
      ]) + ld(person),
    );
    expect(result.author.email).toBeUndefined();
    expect(result.author.id).toBeUndefined();
  });

  test("same profile and id across hydration sources agree and retain provenance", () => {
    const author = { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex" };
    const state = `<script>window.__INITIAL_STATE__ = ${JSON.stringify({ story: { author } })};</script>`;
    const result = parse(cms([author]) + state);
    expect(result.author.name).toBe("Alex Smith");
    expect(result.author.id).toBe(42);
    expect(
      new Set(result.provenance.filter((item) => item.field === "author.id").map((item) => item.source)).size,
    ).toBe(2);
  });

  test("consolidates equivalent conflicting evidence from separate candidates", () => {
    const author = { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "one@example.org" };
    const state = `<script>window.__INITIAL_STATE__ = ${JSON.stringify({ story: { author: { ...author, email: "two@example.org" } } })};</script>`;
    const result = parse(cms([author, author]) + state);
    const entries = result.review.filter(
      (item) => item.reason === "conflicting_value" && item.author.email === author.email,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.provenance.filter((item) => item.field === "author.email")).toHaveLength(2);
  });

  test("many repeated identities preserve the same resolved author", () => {
    const repeated = Array.from({ length: 120 }, () => ({ id: 42, slug: "alex", name: "Alex Smith" }));
    expect(parse(cms(repeated) + ld(person)).author.name).toBe("Alex Smith");
  });
});
