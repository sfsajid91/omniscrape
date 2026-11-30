import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

describe("byline review regressions", () => {
  const pageUrl = "https://example.com/story";
  test("does not attribute an organization byline prefix to a person", () => {
    for (const prefix of ["By", "Written by", "Published by"]) {
      const html = `<div class="byline">${prefix} <span itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Example News</span></span></div>`;
      expect(parseHtml({ html, pageUrl }).author.name).toBe("Unknown Author");
    }
  });
  test("retains linked coauthors separated by a pipe", () => {
    const html = `<p>By <a href="/authors/alice">Alice Smith</a> | <a href="/authors/bob">Bob Jones</a></p>`;
    expect(parseHtml({ html, pageUrl }).authors.map(({ name }) => name)).toEqual(["Alice Smith", "Bob Jones"]);
  });
  test("does not discard a spaced author label as a URL", () => {
    expect(parseHtml({ pageUrl, html: `<meta name="author" content="Author: Carol Lee">` }).author.name).not.toBe(
      "Unknown Author",
    );
    expect(parseHtml({ pageUrl, html: `<meta name="author" content="mailto:carol@example.com">` }).author.name).toBe(
      "Unknown Author",
    );
  });
  test("filters compound editorial titles without losing named coauthors", () => {
    for (const [byline, expected] of [
      ["By Alice Smith | Science &amp; Tech Reporter", ["Alice Smith"]],
      ["By Alice Smith, Science &amp; Tech Reporter and Bob Jones", ["Alice Smith", "Bob Jones"]],
      ["By Alice Smith, Senior Editor and Science &amp; Tech Reporter", ["Alice Smith"]],
      ["By Alice Smith, Arts, Culture &amp; Tech Editor", ["Alice Smith"]],
    ] as const) {
      expect(
        parseHtml({ pageUrl, html: `<div class="byline">${byline}</div>` }).authors.map(({ name }) => name),
      ).toEqual([...expected]);
    }
  });
  test("does not promote later biography links as byline coauthors", () => {
    const html = `<p>By <a href="/authors/alice">Alice Smith</a>, read her profile and <a href="/authors/bob">Bob Jones</a> interview</p>`;
    expect(parseHtml({ html, pageUrl }).authors.map(({ name }) => name)).toEqual(["Alice Smith"]);
  });
  test("ignores related section headings when selecting the current article", () => {
    const html = `<article><p class="byline">By Alice Smith</p><section class="related"><h2><a href="/other">Other story</a></h2></section></article>`;
    expect(parseHtml({ html, pageUrl }).author.name).toBe("Alice Smith");
  });
  test("matches a paginated profile heading to its actual profile URL", () => {
    const url = "https://example.com/authors/alice-smith";
    const person = {
      "@type": "ProfilePage",
      mainEntity: { "@type": "Person", name: "Alice Smith", url, email: "alice@example.com" },
    };
    const html = `<script type="application/ld+json">${JSON.stringify(person)}</script><div class="author-profile"><h1><a href="/authors/alice-smith">Alice Smith</a></h1></div>`;
    expect(parseHtml({ html, pageUrl: `${url}/page/2` }).author).toMatchObject({
      name: "Alice Smith",
      email: "alice@example.com",
    });
  });
});
