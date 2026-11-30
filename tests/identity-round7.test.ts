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

  test("keeps trailing-slash CMS IDs distinct from non-slash IDs without false conflicts", () => {
    const result = parse(
      cms({
        authors: [
          { id: " 42/ ", slug: "alex", name: "Alex Smith", email: "slash@example.org" },
          { id: 42, slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
      }),
    );
    expect(result.author.name).toBe("Unknown Author");
    expect(result.author.email).toBeUndefined();
    expect(result.author.designation).toBeUndefined();
    expect(result.review.some((item) => item.reason === "conflicting_value")).toBe(false);
    expect(result.review.filter((item) => item.reason === "ambiguous_identity")).toHaveLength(2);
  });

  test("preserves CMS ID case sensitivity so distinct IDs do not merge or leak fields", () => {
    const result = parse(
      cms({
        authors: [
          { id: "AbC", slug: "alex", name: "Alex Smith", email: "upper@example.org" },
          { id: "abc", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
      }),
    );
    expect(result.author.name).toBe("Unknown Author");
    expect(result.author.email).toBeUndefined();
    expect(result.author.designation).toBeUndefined();
    expect(result.review.some((item) => item.reason === "conflicting_value")).toBe(false);
    const ambiguous = result.review.filter((item) => item.reason === "ambiguous_identity");
    expect(ambiguous).toHaveLength(2);
    expect(ambiguous.map((item) => [item.author.id, item.author.email, item.author.designation])).toEqual([
      ["AbC", "upper@example.org", undefined],
      ["abc", undefined, "Reporter"],
    ]);
  });

  test("consolidates numeric and whitespace-padded equivalent IDs in review without duplicating author", () => {
    const result = parse(
      cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", email: "alex@example.org" },
          { id: " 42 ", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
          { id: 99, slug: "bob", name: "Bob Writer", url: "/authors/bob" },
        ],
      }),
    );
    expect(result.author.name).toBe("Unknown Author");
    const alexReview = result.review.filter((item) => item.author.name === "Alex Smith");
    expect(alexReview).toHaveLength(1);
    expect(alexReview[0]!.author).toMatchObject({
      name: "Alex Smith",
      id: 42,
      email: "alex@example.org",
      designation: "Reporter",
    });
    expect(alexReview[0]!.provenance.filter((item) => item.field === "author.id")).toHaveLength(2);
    expect(result.review.filter((item) => item.author.name === "Bob Writer")).toHaveLength(1);
  });

  test("bridges colon-containing CMS IDs without misparsing a numeric prefix as a port", () => {
    const result = parse(
      cms({
        authors: [{ id: "123:456", slug: "alex", name: "Alex Smith", email: "alex@example.org" }],
      }) + ld,
    );
    expect(result.author).toMatchObject({ name: "Alex Smith", id: "123:456", email: "alex@example.org" });
    expect(result.review).toEqual([]);
  });

  test("retains exact JSON-LD @id match across hydration and DOM despite a contested slug", () => {
    const result = parse(
      cms({
        authors: [{ id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" }],
        comments: [{ author: { id: 99, slug: "alex", name: "Commenter Alex", email: "comment@example.org" } }],
      }) +
        `<script type="application/ld+json">${JSON.stringify({
          "@type": "NewsArticle",
          url: pageUrl,
          author: {
            "@type": "Person",
            "@id": "#person",
            name: "Alex Smith",
            url: "/authors/alex",
            jobTitle: "Senior Reporter",
          },
        })}</script><a rel="author" href="/authors/alex">Alex Smith</a>`,
    );
    expect(result.author).toMatchObject({
      name: "Alex Smith",
      id: 42,
      email: "alex@example.org",
      designation: "Senior Reporter",
    });
    expect(result.authors).toHaveLength(1);
    expect(result.review.some((item) => item.author.email === "comment@example.org")).toBe(true);
    expect(JSON.stringify(result.author)).not.toContain("comment@example.org");
  });

  test("keeps two distinct JSON-LD @ids sharing a URL isolated even with a DOM link", () => {
    const result = parse(
      `<script type="application/ld+json">${JSON.stringify({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "#person-1",
            name: "Alex Smith",
            url: "/authors/alex",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "#person-2",
            name: "Alex Smith",
            url: "/authors/alex",
            email: "two@example.org",
          },
        ],
      })}</script><a rel="author" href="/authors/alex">Alex Smith</a>`,
    );
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
    const emails = result.review
      .filter((item) => item.author.email)
      .map((item) => item.author.email)
      .sort();
    expect(emails).toEqual(["one@example.org", "two@example.org"]);
  });

  test("treats fragmentless JSON-LD @id as claiming its URL when contested by another @id", () => {
    const page = "https://publisher.example/news/story";
    const profileUrl = "https://publisher.example/authors/alice";

    const hydrationContested = parseHtml({
      pageUrl: page,
      html: `
        <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: {
            pageProps: {
              article: {
                author: {
                  name: "Alice Reporter",
                  url: profileUrl,
                  designation: "Chief Correspondent",
                },
              },
            },
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": profileUrl, name: "Alice Reporter", email: "one@example.org" },
            {
              "@type": "NewsArticle",
              url: page,
              headline: "Story",
              author: {
                "@type": "Person",
                "@id": "#alice2",
                url: profileUrl,
                name: "Alice Reporter",
                email: "two@example.org",
              },
            },
          ],
        })}</script>
      `,
    });
    expect(hydrationContested.author.name).toBe("Unknown Author");
    expect(
      hydrationContested.review.some((item) => item.author.email === "two@example.org" && item.author.designation),
    ).toBe(false);

    const domContested = parseHtml({
      pageUrl: page,
      html: `
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: page,
              headline: "Story",
              author: { "@type": "Person", "@id": profileUrl, name: "Alice Reporter", email: "one@example.org" },
            },
            { "@type": "Person", "@id": "#alice2", url: profileUrl, name: "Alice Reporter", email: "two@example.org" },
          ],
        })}</script>
        <div class="byline"><a href="${profileUrl}">Alice Reporter</a></div>
      `,
    });
    expect(domContested.author.name).toBe("Unknown Author");
    const alice2Review = domContested.review.find((item) => item.author.email === "two@example.org");
    expect(alice2Review).toBeDefined();
    expect(alice2Review!.provenance.some((item) => item.source === "dom-author")).toBe(false);
  });

  test("retains fragmentless JSON-LD @id match against hydration and DOM despite a slug-colliding commenter", () => {
    const page = "https://publisher.example/news/story";
    const profileUrl = "https://publisher.example/authors/alice";
    const result = parseHtml({
      pageUrl: page,
      html: `
        <script id="static-page">${JSON.stringify({
          qt: {
            data: {
              story: {
                authors: [{ id: 10, slug: "alice", name: "Alice Reporter", url: profileUrl }],
                comments: [{ author: { id: 901, slug: "alice", name: "Commenter Alice" } }],
              },
            },
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: page,
          headline: "Story",
          author: { "@type": "Person", "@id": profileUrl, name: "Alice Reporter", email: "alice@example.org" },
        })}</script>
        <div class="byline"><a href="${profileUrl}">Alice Reporter</a></div>
      `,
    });
    expect(result.author).toMatchObject({
      name: "Alice Reporter",
      id: 10,
      slug: "alice",
      email: "alice@example.org",
    });
    expect(result.authors).toHaveLength(1);
  });

  test("does not bridge a contested JSON-LD profile URL to a CMS-ID hydration author", () => {
    const page = "https://publisher.example/news/story";
    const profileUrl = "https://publisher.example/authors/alice";
    const result = parseHtml({
      pageUrl: page,
      html: `
        <script id="static-page">${JSON.stringify({
          qt: {
            data: {
              story: {
                authors: [{ id: 10, slug: "alice", name: "Alice Reporter", bio: "Quintype bio" }],
              },
            },
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": profileUrl, name: "Alice Reporter", email: "one@example.org" },
            {
              "@type": "NewsArticle",
              url: page,
              headline: "Story",
              author: {
                "@type": "Person",
                "@id": "#alice2",
                url: profileUrl,
                name: "Alice Reporter",
                email: "two@example.org",
              },
            },
          ],
        })}</script>
      `,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.review.some((item) => item.author.email === "two@example.org" && item.author.id === 10)).toBe(false);
    expect(result.review.some((item) => item.author.id === 10 && item.author.bio === "Quintype bio")).toBe(true);
  });

  test("preserves transitivity across split JSON-LD fragments sharing a normalized @id despite slug-colliding commenters", () => {
    const page = "https://www.publisher.example/news/story";
    const profileUrl = "https://publisher.example/authors/alice";
    const result = parseHtml({
      pageUrl: page,
      html: `
        <script id="static-page">${JSON.stringify({
          qt: {
            data: {
              story: {
                authors: [{ id: 10, slug: "alice", name: "Alice Reporter", url: profileUrl }],
                comments: [{ author: { id: 901, slug: "alice", name: "Commenter Alice" } }],
              },
            },
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: page,
          headline: "Story",
          author: { "@type": "Person", "@id": "#alice", name: "Alice Reporter", email: "alice@example.org" },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": "https://publisher.example/news/story#alice",
          url: profileUrl,
          name: "Alice Reporter",
          jobTitle: "Reporter",
        })}</script>
      `,
    });
    expect(result.author).toMatchObject({
      name: "Alice Reporter",
      id: 10,
      slug: "alice",
      email: "alice@example.org",
      designation: "Reporter",
    });
    expect(result.authors).toHaveLength(1);
  });

  test("merges split fragmentless JSON-LD @id fragments when one omits url and another provides url", () => {
    const page = "https://publisher.example/news/story";
    const profileUrl = "https://publisher.example/authors/alice";

    const jsonLdOnly = parseHtml({
      pageUrl: page,
      html: `
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: page,
          headline: "Story",
          author: {
            "@type": "Person",
            "@id": "https://publisher.example/entities/42/",
            name: "Alice Reporter",
            email: "alice@example.org",
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: page,
          headline: "Story",
          author: {
            "@type": "Person",
            "@id": "https://publisher.example/entities/42",
            url: profileUrl,
            name: "Alice Reporter",
            jobTitle: "Reporter",
          },
        })}</script>
      `,
    });
    expect(jsonLdOnly.author).toMatchObject({
      name: "Alice Reporter",
      slug: "alice",
      designation: "Reporter",
      email: "alice@example.org",
    });
    expect(jsonLdOnly.authors).toHaveLength(1);
    expect(jsonLdOnly.review).toEqual([]);

    const wwwPage = "https://www.publisher.example/news/story";
    const withHydration = parseHtml({
      pageUrl: wwwPage,
      html: `
        <script id="static-page">${JSON.stringify({
          qt: {
            data: {
              story: {
                authors: [{ id: 10, slug: "alice", name: "Alice Reporter", url: profileUrl }],
                comments: [{ author: { id: 901, slug: "alice", name: "Commenter Alice" } }],
              },
            },
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: wwwPage,
          headline: "Story",
          author: {
            "@type": "Person",
            "@id": "https://www.publisher.example/entities/alice",
            name: "Alice Reporter",
            email: "alice@example.org",
          },
        })}</script>
        <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": "https://publisher.example/entities/alice",
          url: profileUrl,
          name: "Alice Reporter",
          jobTitle: "Reporter",
        })}</script>
      `,
    });
    expect(withHydration.author).toMatchObject({
      name: "Alice Reporter",
      id: 10,
      slug: "alice",
      email: "alice@example.org",
      designation: "Reporter",
    });
    expect(withHydration.authors).toHaveLength(1);
  });

  test("retains exact CMS-ID matching between URL+ID and ID-only records despite a slug-colliding commenter", () => {
    const result = parse(
      cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
          { id: 42, slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
        ],
        comments: [{ author: { id: 99, slug: "alex", name: "Commenter Alex", email: "comment@example.org" } }],
      }),
    );
    expect(result.author).toMatchObject({
      name: "Alex Smith",
      id: 42,
      slug: "alex",
      email: "alex@example.org",
      designation: "Reporter",
    });
    expect(result.authors).toHaveLength(1);
    expect(result.review).toHaveLength(1);
    expect(result.review[0]!.author.id).toBe(99);
  });

  test("does not promote conflicting explicit URLs on a single JSON-LD @id into co-authors", () => {
    const page = "https://publisher.example/news/story";
    const result = parseHtml({
      pageUrl: page,
      html: `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: page, author: { "@id": "https://publisher.example/entities/42" } },
          {
            "@type": "Person",
            "@id": "https://publisher.example/entities/42",
            url: "https://publisher.example/authors/alice",
            name: "Alice Reporter",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://publisher.example/entities/42",
            url: "https://publisher.example/authors/alice-2",
            name: "Alice Reporter",
            email: "two@example.org",
          },
        ],
      })}</script>`,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
  });

  test("does not merge distinct explicit profile URLs through a slug bridge and stays order-independent", () => {
    const a = { id: 42, slug: "alex", name: "Alex Smith", bio: "ID-only bio" };
    const b = { id: 42, url: "/authors/alex-other", name: "Alex Smith", jobTitle: "Other Role" };
    const ab = parse(cms({ authors: [a, b] }) + ld);
    const ba = parse(cms({ authors: [b, a] }) + ld);
    const commentB = parse(cms({ authors: [a], comments: [{ author: b }] }) + ld);

    expect(ab.author.name).toBe("Unknown Author");
    expect(ba.author.name).toBe("Unknown Author");
    expect(commentB.author.name).toBe("Unknown Author");
    expect(ab.authors).toEqual([]);
    expect(ba.authors).toEqual([]);
    expect(commentB.authors).toEqual([]);
  });

  test("retains primary JSON-LD @id and DOM match when a non-primary CMS ID appears on another URL", () => {
    const commentsHtml = cms({
      comments: [
        { author: { id: 42, name: "Alex Smith", url: "/authors/alex", bio: "Comment bio" } },
        { author: { id: 42, name: "Bob Writer", url: "/authors/bob" } },
      ],
    });
    const dom = `<div class="byline"><a href="/authors/alex">Alex Smith</a></div>`;
    const withId = `<script type="application/ld+json">${JSON.stringify({
      "@type": "NewsArticle",
      url: pageUrl,
      author: {
        "@type": "Person",
        "@id": "#alex",
        name: "Alex Smith",
        url: "/authors/alex",
        email: "alex@example.org",
      },
    })}</script>`;
    const withoutId = `<script type="application/ld+json">${JSON.stringify({
      "@type": "NewsArticle",
      url: pageUrl,
      author: { "@type": "Person", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
    })}</script>`;

    const withIdResult = parse(commentsHtml + withId + dom);
    const withoutIdResult = parse(commentsHtml + withoutId + dom);
    expect(withIdResult.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
    expect(withoutIdResult.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
    expect(withIdResult.authors).toHaveLength(1);
    expect(withoutIdResult.authors).toHaveLength(1);
  });

  test("does not promote conflicting records sharing a canonical CMS ID into co-authors", () => {
    const result = parse(
      cms({
        authors: [
          { id: 42, slug: "alice", name: "Alice Reporter", url: "/authors/alice", email: "one@example.org" },
          { id: 42, slug: "alice", name: "Alice Reporter", jobTitle: "Reporter" },
        ],
        comments: [{ author: { id: 99, slug: "alice", name: "Other Alice", url: "/authors/alice" } }],
      }),
    );
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
  });
});
