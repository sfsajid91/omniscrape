import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src";

const pageUrl = "https://example.org/story";
const names = (html: string) => parseHtml({ html, pageUrl }).authors.map((author) => author.name);

describe("DOM attribution regressions", () => {
  test("rejects standalone job titles while retaining coauthors", () => {
    expect(names('<div class="byline">By Science &amp; Tech Reporter</div>')).toEqual([]);
    expect(names('<div class="byline">Arts, Culture &amp; Tech Editor</div>')).toEqual([]);
    expect(names('<div class="byline">By Alice Lee and Bob Jones</div>')).toEqual(["Alice Lee", "Bob Jones"]);
  });
  test("does not treat linked roles or agencies as coauthors", () => {
    expect(
      names('<p>By <a href="/authors/alice">Alice Lee</a> | <a href="/jobs/editor">Senior Editor</a></p>'),
    ).toEqual(["Alice Lee"]);
    expect(names('<p>By <a href="/authors/alice">Alice Lee</a> | <a href="/wire">Reuters</a></p>')).toEqual([
      "Alice Lee",
    ]);
    expect(names('<p>By <a href="/authors/alice">Alice Lee</a> and <a href="/authors/bob">Bob Jones</a></p>')).toEqual([
      "Alice Lee",
      "Bob Jones",
    ]);
    expect(
      names(
        '<p>By <a href="/authors/alice">Alice Lee</a>, <a href="/jobs/editor">Senior Editor</a> and <a href="/authors/bob">Bob Jones</a></p>',
      ),
    ).toEqual(["Alice Lee", "Bob Jones"]);
  });
  test("ignores organization-only labels", () => {
    for (const label of ["Reported by", "Edited by"]) {
      expect(
        names(
          `<div class="byline">${label} <span itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Example News</span></span></div>`,
        ),
      ).toEqual([]);
    }
  });
  test("normalizes author meta labels", () => {
    for (const value of ["Author:Carol Lee", "Author: Carol Lee"]) {
      expect(names(`<meta name="author" content="${value}">`)).toEqual(["Carol Lee"]);
    }
  });
  test("matches a profile heading self-link on a paginated URL", () => {
    const result = parseHtml({
      pageUrl: "https://example.org/authors/alice/page/2?sort=recent",
      html: `<header class="author-profile"><h1><a href="/authors/alice">Alice Lee</a></h1><p class="author-bio">Alice Lee writes about science and technology.</p></header><script type="application/ld+json">{"@type":"Person","name":"Alice Lee","url":"https://example.org/authors/alice"}</script>`,
    });
    expect(result.authors).toHaveLength(1);
    expect(result.authors[0]).toMatchObject({
      name: "Alice Lee",
      bio: "Alice Lee writes about science and technology.",
    });
  });
});
