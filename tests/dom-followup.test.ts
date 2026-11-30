import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const parse = (html: string, pageUrl = "https://example.com/story") => parseHtml({ html, pageUrl });
const names = (html: string) => parse(html).authors.map((author) => author.name);

describe("DOM attribution follow-up", () => {
  test("recognizes complete editorial titles and retains coauthors", () => {
    for (const title of [
      "Science & Technology Reporter",
      "Politics and Environment Editor",
      "Health & Wellness Correspondent",
    ]) {
      expect(names(`<div class="byline">By Alice Smith and Bob Jones, ${title}</div>`)).toEqual([
        "Alice Smith",
        "Bob Jones",
      ]);
    }
    expect(names('<div class="byline">By Alice Smith &amp; Bob Jones</div>')).toEqual(["Alice Smith", "Bob Jones"]);
    expect(names('<div class="byline">By Alice Smith, Bob Reporter</div>')).toEqual(["Alice Smith", "Bob Reporter"]);
  });
  test("does not attribute organizations", () => {
    expect(
      names(
        '<div class="byline"><span itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Example News</span></span></div>',
      ),
    ).toEqual([]);
  });
  test("ignores mail and biography links in unmarked bylines", () => {
    expect(
      names(
        '<p>By <a href="/authors/alice-smith">Alice Smith</a>, read her <a href="/authors/bob-jones">Bob Jones</a> interview or <a href="mailto:alice@example.com">Email Alice</a></p>',
      ),
    ).toEqual(["Alice Smith"]);
  });
  test("ignores nested related headings when identifying the main article", () => {
    expect(
      names(
        '<article><h1>Main story</h1><aside><h2><a href="/other">Related</a></h2></aside><div class="byline">By Alice Smith</div></article>',
      ),
    ).toEqual(["Alice Smith"]);
  });
  test("uses the profile page identity instead of a biography link", () => {
    const result = parse(
      '<div class="author-profile"><h1>Alice Smith</h1><p>Alice worked with <a href="/authors/bob-jones">Bob Jones</a>.</p></div>',
      "https://example.com/authors/alice-smith",
    );
    expect(result.author.name).toBe("Alice Smith");
    expect(result.author.slug).toBe("alice-smith");
  });
  test("retains unlinked itemprop coauthors", () => {
    expect(
      names(
        '<div itemprop="author"><span itemprop="name">Alice Smith</span><span itemprop="name">Bob Jones</span></div>',
      ),
    ).toEqual(["Alice Smith", "Bob Jones"]);
  });
  test("rejects URL and mailto metadata", () => {
    for (const value of ["mailto:alice@example.com", "https://user:pass@example.com/authors/alice"]) {
      expect(names(`<meta name="author" content="${value}">`)).toEqual([]);
    }
  });
  test("ignores script and style content in bylines", () => {
    expect(
      names('<div class="byline">By Alice Smith<script>bad author</script><style>bad style</style></div>'),
    ).toEqual(["Alice Smith"]);
  });
});
