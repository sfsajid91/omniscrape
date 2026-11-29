import { describe, expect, test } from "bun:test";
import { parseHtml } from "../src/index";

const pageUrl = "https://www.publisher.example/story";
const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;
const ld = `<script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", url: pageUrl, author: { "@type": "Person", "@id": "#person", name: "Alex Smith", url: "/authors/alex" } })}</script>`;
const parse = (html: string) => parseHtml({ html, pageUrl });

describe("identity component isolation", () => {
  test("retains exact primary profile despite a contested slug", () => {
    const result = parse(
      cms({
        authors: [{ id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" }],
        comments: [{ author: { id: 99, slug: "alex", name: "Commenter Alex", email: "comment@example.org" } }],
      }) + '<a rel="author" href="/authors/alex">Alex Smith</a>',
    );
    expect(result.author).toMatchObject({ name: "Alex Smith", id: 42, email: "alex@example.org" });
    expect(JSON.stringify(result.author)).not.toContain("comment@example.org");
  });

  test.each(["42 ", "42/ ", " 42", " 42/ "])("bridges a CMS ID with surrounding whitespace: %s", (id) => {
    const result = parse(cms({ authors: [{ id, slug: "alex", name: "Alex Smith", email: "alex@example.org" }] }) + ld);
    expect(result.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
  });

  test("matches URL and ID-only records with the same whitespace-padded CMS ID", () => {
    const result = parse(
      cms({
        authors: [
          { id: " 42", slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
          { id: " 42", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
      }),
    );
    expect(result.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org", designation: "Reporter" });
  });

  test("does not merge distinct IDs sharing an exact profile", () => {
    const result = parse(
      cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "one@example.org" },
          { id: 99, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "two@example.org" },
        ],
      }) + '<a rel="author" href="/authors/alex">Alex Smith</a>',
    );
    expect(result.author.name).toBe("Unknown Author");
    expect(result.author.email).toBeUndefined();
  });

  test("does not bridge distinct IDs sharing a slug", () => {
    const result = parse(
      cms({
        authors: [
          { id: "42 ", slug: "alex", name: "Alex Smith", email: "one@example.org" },
          { id: "99 ", slug: "alex", name: "Alex Smith", email: "two@example.org" },
        ],
      }) + ld,
    );
    expect(result.author.email).toBeUndefined();
    expect(result.author.id).toBeUndefined();
  });

  test("does not combine two CMS identities through an ID-free profile", () => {
    const data = {
      qt: {
        data: {
          comments: [
            { author: { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "one@example.org" } },
            { author: { id: 99, slug: "alex", name: "Alex Smith", url: "/authors/alex", jobTitle: "Editor" } },
          ],
        },
      },
    };
    const person = {
      "@type": "ProfilePage",
      mainEntity: { "@type": "Person", name: "Alex Smith", url: "https://publisher.example/authors/alex" },
    };
    const result = parseHtml({
      html: `<script id="static-page">${JSON.stringify(data)}</script><script type="application/ld+json">${JSON.stringify(person)}</script>`,
      pageUrl: "https://publisher.example/authors/alex",
    });
    expect(result.author.email).toBeUndefined();
    expect(result.author.designation).toBeUndefined();
  });

  test("trims padded CMS string IDs without creating false ID conflicts", () => {
    const result = parse(
      cms({
        authors: [
          { id: " 42", slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
          { id: "42 ", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
      }),
    );
    expect(result.author).toMatchObject({
      name: "Alex Smith",
      id: "42",
      email: "alex@example.org",
      designation: "Reporter",
    });
    expect(result.review).toEqual([]);

    const numericResult = parse(
      cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex" },
          { id: " 42 ", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
      }),
    );
    expect(numericResult.author.id).toBe(42);
    expect(numericResult.author.designation).toBe("Reporter");
    expect(numericResult.review).toEqual([]);
  });
});
