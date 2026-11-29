import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

describe("review regressions", () => {
  test("keeps distinct JSON-LD fragment identities apart", () => {
    const people = [1, 2].map((n) => ({
      "@type": "Person",
      "@id": `https://example.com/team#person-${n}`,
      url: `https://example.com/team#alex-${n}`,
      name: "Alex Smith",
      email: `alex${n}@example.com`,
    }));
    const result = parseHtml({
      pageUrl: "https://example.com/story",
      html: `<script type="application/ld+json">${JSON.stringify({ "@type": "Article", author: people })}</script>`,
    });
    expect(result.authors).toHaveLength(2);
  });
  test("does not merge fragment identities that share a non-profile URL", () => {
    const people = [1, 2].map((n) => ({
      "@type": "Person",
      "@id": `https://example.com/team#person-${n}`,
      url: "https://example.com/team",
      name: "Alex Smith",
      email: `alex${n}@example.com`,
    }));
    const result = parseHtml({
      pageUrl: "https://example.com/story",
      html: `<script type="application/ld+json">${JSON.stringify({ "@type": "Article", author: people })}</script>`,
    });
    expect(result.authors).toHaveLength(2);
    expect(result.authors.map((author) => author.email).sort()).toEqual(["alex1@example.com", "alex2@example.com"]);
  });
  test("keeps distinct fragment URLs without graph IDs apart", () => {
    const people = [1, 2].map((n) => ({
      "@type": "Person",
      url: `https://example.com/team#person-${n}`,
      name: `Writer ${n}`,
    }));
    const result = parseHtml({
      pageUrl: "https://example.com/story",
      html: `<script type="application/ld+json">${JSON.stringify({ "@type": "Article", author: people })}</script>`,
    });
    expect(result.authors.map((author) => author.name)).toEqual(["Writer 1", "Writer 2"]);
  });
  test("does not interpret editorial job titles as authors", () => {
    for (const title of ["Science &amp; Tech Reporter", "Arts and Culture Editor"]) {
      const result = parseHtml({
        pageUrl: "https://example.com/story",
        html: `<div class="byline">By Alice Smith, ${title}</div>`,
      });
      expect(result.authors.map((a) => a.name)).toEqual(["Alice Smith"]);
    }
  });
  test("retains plain byline next to nested organization", () => {
    const result = parseHtml({
      pageUrl: "https://example.com/story",
      html: `<div class="byline">By Alice Reporter, <span itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Publisher</span></span></div>`,
    });
    expect(result.author.name).toBe("Alice Reporter");
  });
  test("rejects inline Nuxt reviver containers", () => {
    for (const payload of [
      ["Reactive", { a: { b: 1 } }],
      ["Ref", [-7, 100000000, 0, 1]],
    ]) {
      const result = parseHtml({
        pageUrl: "https://example.com/story",
        html: `<script id="__NUXT_DATA__">${JSON.stringify(payload)}</script>`,
      });
      expect(result.issues.some((i) => i.message.includes("Nuxt graph limit"))).toBe(true);
    }
  });
});
