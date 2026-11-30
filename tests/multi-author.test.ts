import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { createPageContext, DEFAULT_LIMITS, isIndividualProfileUrl } from "../src/core/context";
import type { AuthorCandidate } from "../src/core/evidence";
import { identityIndex } from "../src/core/resolver";
import { parseHtml } from "../src/index";
import { ParserOutputSchema } from "../src/types";

const page = "https://publisher.example/story";
const article = (authors: unknown[]) =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", url: page, author: authors })}</script>`;

describe("confirmed authors array", () => {
  test("returns an empty array when no target is evidenced", () => {
    const result = parseHtml({ html: `<title>Story</title>`, pageUrl: page });
    expect(result.authors).toEqual([]);
  });

  test("mirrors a resolved single author and records indexed provenance", () => {
    const result = parseHtml({
      html: article([{ "@type": "Person", name: "Alice Reporter", url: "/authors/alice", email: "alice@example.org" }]),
      pageUrl: page,
    });
    expect(result.authors).toHaveLength(1);
    expect(result.authors[0]).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(
      result.provenance.some(({ field, value }) => field === "authors[0].name" && value === "Alice Reporter"),
    ).toBe(true);
    expect(
      result.provenance.some(({ field, value }) => field === "authors[0].email" && value === "alice@example.org"),
    ).toBe(true);
  });

  test("exposes only explicit current-article co-authors in source order", () => {
    const result = parseHtml({
      html: article([
        { "@type": "Person", name: "Alice Reporter" },
        { "@type": "Person", name: "Bob Writer" },
      ]),
      pageUrl: page,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(result.review.map(({ author }) => author.name).sort()).toEqual(["Alice Reporter", "Bob Writer"]);
  });

  test("collapses duplicate explicit identities but keeps same-name distinct identities", () => {
    const result = parseHtml({
      html: article([
        { "@type": "Person", name: "Alex Smith", url: "/authors/alex-one", email: "one@example.org" },
        { "@type": "Person", name: "Alex Smith", url: "/authors/alex-two", email: "two@example.org" },
        { "@type": "Person", name: "Alex Smith", url: "/authors/alex-one", email: "one@example.org" },
      ]),
      pageUrl: page,
    });
    expect(result.authors.map(({ name, email }) => [name, email])).toEqual([
      ["Alex Smith", "one@example.org"],
      ["Alex Smith", "two@example.org"],
    ]);
  });

  test("requires agreeing explicit membership across article and DOM groups", () => {
    const html =
      article([
        { "@type": "Person", name: "Alice Reporter", url: "/authors/alice" },
        { "@type": "Person", name: "Bob Writer", url: "/authors/bob" },
      ]) +
      `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/charlie">Charlie Editor</a></div>`;
    const result = parseHtml({ html, pageUrl: page });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
  });

  test("forms an explicit hydration authors-array group with separate contacts", () => {
    const payload = {
      props: {
        pageProps: {
          story: {
            authors: [
              { name: "Dana Reporter", url: "https://publisher.example/authors/dana", email: "dana@example.org" },
              { name: "Eli Writer", url: "https://publisher.example/authors/eli", email: "eli@example.org" },
            ],
          },
        },
      },
    };
    const result = parseHtml({ html: `<script id="__NEXT_DATA__">${JSON.stringify(payload)}</script>`, pageUrl: page });
    expect(result.authors.map(({ name, email }) => [name, email])).toEqual([
      ["Dana Reporter", "dana@example.org"],
      ["Eli Writer", "eli@example.org"],
    ]);
    expect(
      result.provenance.some(
        ({ field, sourcePath }) => field === "authors[1].email" && sourcePath.endsWith(".authors[1].email"),
      ),
    ).toBe(true);
  });

  test("keeps historical output input parseable with a default empty authors array", () => {
    const oldOutput = {
      url: page,
      parsedAt: "2026-10-25T00:00:00Z",
      techStack: {},
      author: { name: "Unknown Author" },
      editorial: {},
      metadata: {},
    };
    expect(ParserOutputSchema.parse(oldOutput).authors).toEqual([]);
  });
  test("propagates a current-article group to Person fragments emitted earlier", () => {
    const graph = {
      "@context": "https://schema.org",
      "@graph": [
        { "@id": "#alice", "@type": "Person", name: "Alice Reporter", url: "/authors/alice" },
        { "@id": "#bob", "@type": "Person", name: "Bob Writer", url: "/authors/bob" },
        { "@type": "NewsArticle", url: page, author: [{ "@id": "#alice" }, { "@id": "#bob" }] },
      ],
    };
    const result = parseHtml({
      html: `<script type="application/ld+json">${JSON.stringify(graph)}</script>`,
      pageUrl: page,
    });
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(
      result.provenance.some(
        ({ field, sourcePath }) => field === "authors[0].name" && sourcePath.endsWith("@graph[0].name"),
      ),
    ).toBe(true);
  });

  test("forms a shared group from one explicit DOM byline container", () => {
    const result = parseHtml({
      html: `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/bob">Bob Writer</a></div>`,
      pageUrl: page,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
  });

  test("forms a shared group from a single meta-author element", () => {
    const result = parseHtml({ html: `<meta name="author" content="Alice Reporter and Bob Writer">`, pageUrl: page });
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(
      result.provenance.filter(({ field }) => field === "authors[0].name" || field === "authors[1].name"),
    ).toHaveLength(2);
  });

  test("withholds a conflicting co-author email without borrowing it across members", () => {
    const graph = {
      "@context": "https://schema.org",
      "@graph": [
        { "@id": "#alice", "@type": "Person", name: "Alice Reporter", url: "/authors/alice", email: "one@example.org" },
        { "@id": "#alice", email: "two@example.org" },
        {
          "@type": "NewsArticle",
          url: page,
          author: [
            { "@id": "#alice" },
            { "@type": "Person", name: "Bob Writer", url: "/authors/bob", email: "bob@example.org" },
          ],
        },
      ],
    };
    const result = parseHtml({
      html: `<script type="application/ld+json">${JSON.stringify(graph)}</script>`,
      pageUrl: page,
    });
    expect(result.authors.map(({ name, email }) => [name, email])).toEqual([
      ["Alice Reporter", undefined],
      ["Bob Writer", "bob@example.org"],
    ]);
    expect(
      result.provenance.some(({ field, value }) => field === "authors[0].email" && value === "one@example.org"),
    ).toBe(false);
    expect(
      result.provenance.some(({ field, value }) => field === "authors[1].email" && value === "bob@example.org"),
    ).toBe(true);
  });

  test("same-name explicit identities remain separate members of a confirmed group", () => {
    const result = parseHtml({
      html: article([
        { "@type": "Person", name: "Alex Smith", url: "/authors/alex-one", email: "one@example.org" },
        { "@type": "Person", name: "Alex Smith", url: "/authors/alex-two", email: "two@example.org" },
      ]),
      pageUrl: page,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors.map(({ email }) => email)).toEqual(["one@example.org", "two@example.org"]);
  });

  test("ignores ungrouped non-primary people when determining co-author membership", () => {
    const html =
      article([
        { "@type": "Person", name: "Alice Reporter", url: "/authors/alice" },
        { "@type": "Person", name: "Bob Writer", url: "/authors/bob" },
      ]) +
      `<script type="application/ld+json">${JSON.stringify({ "@type": "Person", name: "Related Person", email: "related@example.org" })}</script>`;
    const result = parseHtml({ html, pageUrl: page });
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(result.review.some(({ author }) => author.name === "Related Person")).toBe(true);
  });

  test("does not infer a shared group from independent equal-ranked targets", () => {
    const result = parseHtml({
      html: `<script id="__NEXT_DATA__">${JSON.stringify({
        props: {
          pageProps: {
            author: { name: "Alice Reporter", url: "https://publisher.example/authors/alice" },
            profile: { name: "Bob Writer", url: "https://publisher.example/authors/bob" },
          },
        },
      })}</script>`,
      pageUrl: page,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
  });

  test("keeps source order from the first agreeing authorship group", () => {
    const html =
      article([
        { "@type": "Person", name: "Alice Reporter", url: "/authors/alice" },
        { "@type": "Person", name: "Bob Writer", url: "/authors/bob" },
      ]) +
      `<div class="byline"><a href="/authors/bob">Bob Writer</a> and <a href="/authors/alice">Alice Reporter</a></div>`;
    const result = parseHtml({ html, pageUrl: page });
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
  });
  test("does not infer co-authorship from comment authors", () => {
    const result = parseHtml({
      html: `<script type="application/ld+json">${JSON.stringify({
        "@type": "NewsArticle",
        url: page,
        headline: "A story with reader responses",
        comment: [
          {
            "@type": "Comment",
            author: [
              { "@type": "Person", name: "Commenter One" },
              { "@type": "Person", name: "Commenter Two" },
            ],
          },
        ],
      })}</script>`,
      pageUrl: page,
    });
    expect(result.author.name).toBe("Unknown Author");
    expect(result.authors).toEqual([]);
  });

  test("deduplicates alias-matched JSON-LD @id and URL co-authors alone and with DOM", () => {
    const ldAuthors = [
      {
        "@type": "Person",
        "@id": "#alice",
        name: "Alice Reporter",
        url: "/journalists/alice",
        email: "alice@example.org",
      },
      {
        "@type": "Person",
        name: "Alice Reporter",
        url: "/journalists/alice",
        jobTitle: "Senior Reporter",
      },
      { "@type": "Person", name: "Bob Writer", url: "/journalists/bob" },
    ];

    const alone = parseHtml({ html: article(ldAuthors), pageUrl: page });
    expect(alone.authors).toHaveLength(2);
    expect(alone.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(alone.authors[0]).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });

    const withDom = parseHtml({
      html:
        article(ldAuthors) +
        `<div class="byline"><a href="/journalists/alice">Alice Reporter</a> and <a href="/journalists/bob">Bob Writer</a></div>`,
      pageUrl: page,
    });
    expect(withDom.authors).toHaveLength(2);
    expect(withDom.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(withDom.authors[0]).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });
  });

  test("deduplicates CMS-bridged hydration co-authors and merges their fields", () => {
    const payload = {
      props: {
        pageProps: {
          story: {
            authors: [
              { id: " 42", slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
              { id: "42 ", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
              { id: 99, slug: "bob", name: "Bob Writer", url: "/authors/bob" },
            ],
          },
        },
      },
    };
    const result = parseHtml({
      html: `<script id="__NEXT_DATA__">${JSON.stringify(payload)}</script>`,
      pageUrl: page,
    });
    expect(result.authors).toHaveLength(2);
    expect(result.authors[0]).toMatchObject({
      name: "Alex Smith",
      id: "42",
      email: "alex@example.org",
      designation: "Reporter",
    });
    expect(result.authors[1]).toMatchObject({ name: "Bob Writer", id: 99 });
  });

  test("deduplicates alias-matched JSON-LD @id and URL co-authors despite slug-colliding commenters", () => {
    const cmsHtml = `<script id="static-page">${JSON.stringify({
      qt: {
        data: {
          story: {
            comments: [
              { author: { id: 901, slug: "alice", name: "Commenter Alice", email: "c1@example.org" } },
              { author: { id: 902, slug: "bob", name: "Commenter Bob", email: "c2@example.org" } },
            ],
          },
        },
      },
    })}</script>`;
    const ldAuthors = [
      {
        "@type": "Person",
        "@id": "#alice",
        name: "Alice Reporter",
        url: "/journalists/alice",
        email: "alice@example.org",
      },
      {
        "@type": "Person",
        name: "Alice Reporter",
        url: "/journalists/alice",
        jobTitle: "Senior Reporter",
      },
      { "@type": "Person", "@id": "#bob", name: "Bob Writer", url: "/journalists/bob" },
    ];
    const result = parseHtml({
      html:
        cmsHtml +
        article(ldAuthors) +
        `<div class="byline"><a href="/journalists/alice">Alice Reporter</a> and <a href="/journalists/bob">Bob Writer</a></div>`,
      pageUrl: page,
    });
    expect(result.authors).toHaveLength(2);
    expect(result.authors.map(({ name }) => name)).toEqual(["Alice Reporter", "Bob Writer"]);
    expect(result.authors[0]).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });
  });

  test("deduplicates CMS-bridged co-authors and agrees with DOM despite a slug-colliding commenter", () => {
    const result = parseHtml({
      pageUrl: "https://www.publisher.example/story",
      html: `<script id="static-page">${JSON.stringify({
        qt: {
          data: {
            story: {
              authors: [
                { id: " 42", slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "alex@example.org" },
                { id: "42 ", slug: "alex", name: "Alex Smith", jobTitle: "Reporter" },
                { id: 99, slug: "bob", name: "Bob Writer", url: "/authors/bob" },
              ],
              comments: [{ author: { id: 901, slug: "alex", name: "Commenter Alex" } }],
            },
          },
        },
      })}</script><div class="byline"><a href="/authors/alex">Alex Smith</a> and <a href="/authors/bob">Bob Writer</a></div>`,
    });
    expect(result.authors).toHaveLength(2);
    expect(result.authors[0]).toMatchObject({
      name: "Alex Smith",
      id: "42",
      email: "alex@example.org",
      designation: "Reporter",
    });
    expect(result.authors[1]).toMatchObject({ name: "Bob Writer", id: 99 });
  });

  test("does not promote contested JSON-LD profile URL collisions into co-authors", () => {
    const pageUrl = "https://www.publisher.example/story";
    const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

    const contestedByComments = parseHtml({
      pageUrl,
      html:
        ld({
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
            { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
          ],
        }) +
        cms({
          comments: [
            { author: { id: 42, name: "Commenter One", url: "/authors/alice" } },
            { author: { id: 99, name: "Commenter Two", url: "/authors/alice" } },
          ],
        }),
    });
    expect(contestedByComments.author.name).toBe("Unknown Author");
    expect(contestedByComments.authors).toEqual([]);

    const contestedByGraph = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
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
              { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
            ],
          },
          { "@type": "Person", "@id": "#other-alice", name: "Other Alice", url: "/authors/alice" },
        ],
      }),
    });
    expect(contestedByGraph.author.name).toBe("Unknown Author");
    expect(contestedByGraph.authors).toEqual([]);

    const fragmentlessAndFragment = parseHtml({
      pageUrl,
      html: ld({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "https://www.publisher.example/authors/alice",
            name: "Alice Reporter",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "#alice-2",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "two@example.org",
          },
        ],
      }),
    });
    expect(fragmentlessAndFragment.author.name).toBe("Unknown Author");
    expect(fragmentlessAndFragment.authors).toEqual([]);

    for (const comments of [
      [
        { author: { id: 42, name: "Alice Reporter", url: "/authors/alice" } },
        { author: { id: 42, name: "Alice Reporter", url: "/authors/alice-other" } },
      ],
      [
        { author: { id: 42, name: "Alice Reporter", url: "/authors/alice" } },
        { author: { id: 99, name: "Commenter Two", url: "/authors/alice" } },
      ],
    ]) {
      const cmsCollision = parseHtml({
        pageUrl,
        html: cms({
          authors: [
            { id: 42, name: "Alice Reporter", bio: "CMS Bio" },
            { name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
          ],
          comments,
        }),
      });
      expect(cmsCollision.author.name).toBe("Unknown Author");
      expect(cmsCollision.authors).toEqual([]);
    }

    const splitMultiUrlGraph = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: pageUrl,
            author: [
              { "@id": "#alice" },
              { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
            ],
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Reporter", email: "one@example.org" },
          { "@type": "Person", "@id": "#alice", url: "/authors/alice" },
          { "@type": "Person", "@id": "#alice", url: "/authors/alice-2" },
        ],
      }),
    });
    expect(splitMultiUrlGraph.author.name).toBe("Unknown Author");
    expect(splitMultiUrlGraph.authors).toEqual([]);

    const fragmentAuthorProfile = parseHtml({
      pageUrl,
      html: ld({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "one@example.org",
          },
          { "@type": "Person", name: "Alice Reporter", url: "/authors/alice#bio", jobTitle: "Senior Reporter" },
        ],
      }),
    });
    expect(fragmentAuthorProfile.author.name).toBe("Unknown Author");
    expect(fragmentAuthorProfile.authors).toEqual([]);

    const namedMultiUrlGraph = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: pageUrl,
            author: [
              { "@id": "#alice" },
              { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
            ],
          },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "one@example.org",
          },
          { "@type": "Person", "@id": "#alice", url: "/authors/alice-2" },
        ],
      }),
    });
    expect(namedMultiUrlGraph.author.name).toBe("Unknown Author");
    expect(namedMultiUrlGraph.authors).toEqual([]);

    const splitContestsOther = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#other" } },
            {
              "@type": "Person",
              "@id": "#other",
              name: "Other Alice",
              url: "/authors/alice-2",
              email: "other@example.org",
            },
            { "@type": "Person", "@id": "#alice", name: "Alice Reporter", email: "one@example.org" },
            { "@type": "Person", "@id": "#alice", url: "/authors/alice" },
            { "@type": "Person", "@id": "#alice", url: "/authors/alice-2" },
          ],
        }) + cms({ authors: [{ id: 99, name: "Other Alice", url: "/authors/alice-2", bio: "Hydration bio" }] }),
    });
    expect(splitContestsOther.author.name).toBe("Unknown Author");
    expect(splitContestsOther.authors).toEqual([]);

    const nonAllowlistedTwoIds = parseHtml({
      pageUrl,
      html: ld({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "#alice-1",
            name: "Alice Reporter",
            url: "/journalists/alice",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "#alice-2",
            name: "Alice Reporter",
            url: "/journalists/alice",
            email: "two@example.org",
          },
        ],
      }),
    });
    expect(nonAllowlistedTwoIds.authors).toEqual([]);

    const nonAllowlistedTwoCms = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { id: 42, name: "Alice Reporter", bio: "Bio 1" },
          { id: 99, name: "Alice Reporter", jobTitle: "Reporter" },
        ],
        comments: [
          { author: { id: 42, name: "Alice Reporter", url: "/journalists/alice" } },
          { author: { id: 99, name: "Alice Reporter", url: "/journalists/alice" } },
        ],
      }),
    });
    expect(nonAllowlistedTwoCms.authors).toEqual([]);

    const nonAllowlistedFragment = parseHtml({
      pageUrl,
      html: ld({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/journalists/alice",
            email: "one@example.org",
          },
          { "@type": "Person", name: "Alice Reporter", url: "/journalists/alice#bio", jobTitle: "Senior Reporter" },
        ],
      }),
    });
    expect(nonAllowlistedFragment.authors).toEqual([]);

    const contestedSlugCoAuthors = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", bio: "CMS Bio" },
          { name: "Alex Smith", url: "/authors/alex", jobTitle: "Senior Reporter" },
        ],
        comments: [{ author: { id: 99, slug: "alex", name: "Commenter Alex" } }],
      }),
    });
    expect(contestedSlugCoAuthors.author.name).toBe("Unknown Author");
    expect(contestedSlugCoAuthors.authors).toEqual([]);

    const crossScriptVariantId = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: pageUrl,
          author: [
            { "@type": "Person", "@id": "#alice", name: "Alice Reporter", email: "one@example.org" },
            { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
          ],
        }) +
        ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "https://publisher.example/story#alice", url: "/authors/alice" },
            { "@type": "Person", "@id": "https://publisher.example/story#alice", url: "/authors/alice-2" },
          ],
        }),
    });
    expect(crossScriptVariantId.author.name).toBe("Unknown Author");
    expect(crossScriptVariantId.authors).toEqual([]);
  });

  test("retains distinct same-name co-authors despite a slug-colliding commenter", () => {
    const pageUrl = "https://www.publisher.example/story";
    const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;
    const commenter = [{ author: { id: 901, slug: "alex", name: "Commenter Alex" } }];

    const urlOnlyDistinct = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { slug: "alex", name: "Alex Smith", url: "/staff/alex", email: "staff@example.org" },
          { slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "authors@example.org" },
        ],
        comments: commenter,
      }),
    });
    expect(urlOnlyDistinct.authors.map(({ email }) => email)).toEqual(["staff@example.org", "authors@example.org"]);

    const cmsAndUrlDistinct = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", url: "/staff/alex", email: "staff@example.org" },
          { id: 99, slug: "alex", name: "Alex Smith", url: "/authors/alex", email: "authors@example.org" },
        ],
        comments: commenter,
      }),
    });
    expect(cmsAndUrlDistinct.authors.map(({ id, email }) => [id, email])).toEqual([
      [42, "staff@example.org"],
      [99, "authors@example.org"],
    ]);

    const cmsOnlyDistinct = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { id: 42, slug: "alex", name: "Alex Smith", email: "one@example.org" },
          { id: 99, slug: "alex", name: "Alex Smith", email: "two@example.org" },
        ],
        comments: commenter,
      }),
    });
    expect(cmsOnlyDistinct.authors.map(({ id, email }) => [id, email])).toEqual([
      [42, "one@example.org"],
      [99, "two@example.org"],
    ]);

    const reversedContestedSlugBridge = parseHtml({
      pageUrl,
      html: cms({
        authors: [
          { name: "Alex Smith", url: "/authors/alex", jobTitle: "Senior Reporter" },
          { id: 42, slug: "alex", name: "Alex Smith", bio: "CMS Bio" },
        ],
        comments: [{ author: { id: 99, slug: "alex", name: "Commenter Alex" } }],
      }),
    });
    expect(reversedContestedSlugBridge.author.name).toBe("Unknown Author");
    expect(reversedContestedSlugBridge.authors).toEqual([]);
  });

  test("handles collective directory fragments, canonical AMP fragments, and external profiles", () => {
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

    const teamFragments = parseHtml({
      pageUrl: "https://example.com/story",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/story",
        author: [
          { "@type": "Person", name: "Alex Smith", url: "/about/team#alex-1", email: "alex1@example.com" },
          { "@type": "Person", name: "Alex Smith", url: "/about/team#alex-2", email: "alex2@example.com" },
        ],
      }),
    });
    expect(teamFragments.authors.map(({ email }) => email)).toEqual(["alex1@example.com", "alex2@example.com"]);

    const teamNonMerge = parseHtml({
      pageUrl: "https://example.com/story",
      html:
        ld({
          "@type": "NewsArticle",
          url: "https://example.com/story",
          author: { "@type": "Person", name: "Alice Reporter", url: "/about/team#alice", email: "alice@example.org" },
        }) +
        `<script id="__NEXT_DATA__">${JSON.stringify({
          props: {
            pageProps: {
              staffMember: { name: "Alice Reporter", url: "/about/team", jobTitle: "Managing Editor" },
            },
          },
        })}</script>`,
    });
    expect(teamNonMerge.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(teamNonMerge.author.designation).toBeUndefined();

    const ampCanonicalFragments = parseHtml({
      pageUrl: "https://example.com/amp/2026/story",
      html:
        `<link rel="canonical" href="https://example.com/2026/story">` +
        ld({
          "@type": "NewsArticle",
          url: "https://example.com/2026/story",
          author: [
            { "@type": "Person", name: "Alex Smith", url: "/2026/story#alex-1", email: "alex1@example.com" },
            { "@type": "Person", name: "Alex Smith", url: "/2026/story#alex-2", email: "alex2@example.com" },
          ],
        }),
    });
    expect(ampCanonicalFragments.authors.map(({ email }) => email)).toEqual(["alex1@example.com", "alex2@example.com"]);

    const sharedExternalProfile = parseHtml({
      pageUrl: "https://publisher.example/story",
      html: ld({
        "@type": "NewsArticle",
        url: "https://publisher.example/story",
        author: [
          {
            "@type": "Person",
            "@id": "#alice-1",
            name: "Alice Smith",
            url: "https://alicesmith.example/about",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "#alice-2",
            name: "Alice Smith",
            url: "https://alicesmith.example/about",
            email: "two@example.org",
          },
        ],
      }),
    });
    expect(sharedExternalProfile.authors).toEqual([]);
  });

  test("tracks non-HTTP JSON-LD @id conflicts without leaking into provenance.entity", () => {
    const pageUrl = "https://www.publisher.example/story";
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
    const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;

    const splitBlankNode = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "_:alice",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "_:alice",
            name: "Alice Reporter",
            url: "/authors/alice-2",
            email: "two@example.org",
          },
        ],
      }),
    });
    expect(splitBlankNode.author.name).toBe("Unknown Author");
    expect(splitBlankNode.authors).toEqual([]);

    const urlLessBlankVsAuthor = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: pageUrl,
            author: [
              { "@id": "_:alice" },
              { "@type": "Person", name: "Alice Reporter", url: "/authors/alice", jobTitle: "Senior Reporter" },
            ],
          },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "one@example.org" },
          { "@type": "Person", "@id": "_:alice", url: "/authors/alice" },
          { "@type": "Person", "@id": "_:alice", url: "/authors/alice-2" },
        ],
      }),
    });
    expect(urlLessBlankVsAuthor.author.name).toBe("Unknown Author");
    expect(urlLessBlankVsAuthor.authors).toEqual([]);

    const urnContestsHydration = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#other" } },
            {
              "@type": "Person",
              "@id": "#other",
              name: "Other Alice",
              url: "/authors/alice-2",
              email: "other@example.org",
            },
            { "@type": "Person", "@id": "urn:author:alice", name: "Alice Reporter", email: "one@example.org" },
            { "@type": "Person", "@id": "urn:author:alice", url: "/authors/alice" },
            { "@type": "Person", "@id": "urn:author:alice", url: "/authors/alice-2" },
          ],
        }) + cms({ authors: [{ id: 99, name: "Other Alice", url: "/authors/alice-2", bio: "Hydration bio" }] }),
    });
    expect(urnContestsHydration.author.name).toBe("Unknown Author");
    expect(urnContestsHydration.authors).toEqual([]);
  });

  test("ignores non-profile fragment URLs in split JSON-LD sharedExplicitUrlsFor", () => {
    const pageUrl = "https://www.publisher.example/story";
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
    const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;

    const teamFirst = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#alice" } },
          { "@type": "Person", "@id": "#alice", name: "Alice Reporter", url: "/team" },
          { "@type": "Person", "@id": "#alice", url: "/team#alice", email: "alice@example.org" },
        ],
      }),
    });
    const fragmentFirst = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/team#alice",
            email: "alice@example.org",
          },
          { "@type": "Person", "@id": "#alice", url: "/team" },
        ],
      }),
    });
    expect(teamFirst.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(fragmentFirst.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });

    const profileWithStoryFragmentSibling = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#alice" } },
            {
              "@type": "Person",
              "@id": "#alice",
              name: "Alice Reporter",
              url: "/authors/alice",
              email: "alice@example.org",
            },
            { "@type": "Person", "@id": "#alice", url: "/story#alice" },
          ],
        }) +
        cms({
          authors: [{ id: 42, name: "Alice Reporter", url: "/authors/alice", bio: "Hydration bio" }],
        }),
    });
    expect(profileWithStoryFragmentSibling.author).toMatchObject({
      name: "Alice Reporter",
      id: 42,
      bio: "Hydration bio",
      email: "alice@example.org",
    });
    expect(profileWithStoryFragmentSibling.authors).toHaveLength(1);
  });

  test("handles non-allowlisted profile fragments, canonical AMP root fragments, and non-HTTP @id equivalence", () => {
    const pageUrl = "https://www.publisher.example/story";
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
    const cms = (story: object) => `<script id="static-page">${JSON.stringify({ qt: { data: { story } } })}</script>`;

    // Finding 1: non-allowlisted profile route with fragment
    const journalistCoauthors = parseHtml({
      pageUrl,
      html: ld({
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          {
            "@type": "Person",
            "@id": "#alice-1",
            name: "Alice Reporter",
            url: "/journalists/alice",
            email: "one@example.org",
          },
          {
            "@type": "Person",
            "@id": "#alice-2",
            name: "Alice Reporter",
            url: "/journalists/alice#bio",
            email: "two@example.org",
          },
        ],
      }),
    });
    expect(journalistCoauthors.authors).toEqual([]);

    const journalistSingleCms = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/journalists/alice#bio",
            email: "alice@example.org",
          },
        }) + cms({ authors: [{ id: 42, name: "Alice Reporter", url: "/journalists/alice", bio: "Hydration bio" }] }),
    });
    expect(journalistSingleCms.author).toMatchObject({
      name: "Alice Reporter",
      id: 42,
      bio: "Hydration bio",
      email: "alice@example.org",
    });

    const journalistSplitConflicted = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            url: "/journalists/alice#bio",
            email: "alice@example.org",
          },
          { "@type": "Person", "@id": "#alice", url: "/journalists/alice-2#bio" },
        ],
      }),
    });
    expect(journalistSplitConflicted.author.name).toBe("Unknown Author");
    expect(journalistSplitConflicted.authors).toEqual([]);

    // Finding 2: split blank node fragments with unrelated #other claiming same profile URL
    const splitBlankWithOther = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "_:alice" } },
          {
            "@type": "Person",
            "@id": "_:alice",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "alice@example.org",
          },
          { "@type": "Person", "@id": "_:alice", jobTitle: "Senior Reporter" },
          { "@type": "Person", "@id": "#other", name: "Other Alice", url: "/authors/alice" },
        ],
      }),
    });
    expect(splitBlankWithOther.author).toMatchObject({
      name: "Alice Reporter",
      slug: "alice",
      designation: "Senior Reporter",
      email: "alice@example.org",
    });
    expect(splitBlankWithOther.provenance.find(({ field }) => field === "author.name")?.entity).toBe(
      "https://www.publisher.example/authors/alice",
    );

    // Finding 3: single _:alice with fragment profile + CMS slug bridge, and order-independent fragment preference
    const blankFragmentPlusCms = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: pageUrl,
          author: {
            "@id": "_:alice",
            "@type": "Person",
            name: "Alice Reporter",
            url: "/authors/alice#bio",
            email: "alice@example.org",
          },
        }) + cms({ authors: [{ id: 42, slug: "alice", name: "Alice Reporter", bio: "Hydration bio" }] }),
    });
    expect(blankFragmentPlusCms.author).toMatchObject({
      name: "Alice Reporter",
      id: 42,
      slug: "alice",
      bio: "Hydration bio",
      email: "alice@example.org",
    });

    for (const id of ["#alice", "_:alice"]) {
      const fragFirst = parseHtml({
        pageUrl,
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: { "@id": id } },
            {
              "@type": "Person",
              "@id": id,
              name: "Alice Reporter",
              url: "/authors/alice#bio",
              email: "alice@example.org",
            },
            { "@type": "Person", "@id": id, url: "/authors/alice" },
          ],
        }),
      });
      const baseFirst = parseHtml({
        pageUrl,
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: { "@id": id } },
            {
              "@type": "Person",
              "@id": id,
              name: "Alice Reporter",
              url: "/authors/alice",
              email: "alice@example.org",
            },
            { "@type": "Person", "@id": id, url: "/authors/alice#bio" },
          ],
        }),
      });
      expect(fragFirst.author).toEqual(baseFirst.author);
      expect(fragFirst.authors).toEqual(baseFirst.authors);
      expect(fragFirst.provenance.map(({ field, entity }) => [field, entity])).toEqual(
        baseFirst.provenance.map(({ field, entity }) => [field, entity]),
      );
    }

    // Finding 4: strict equivalence relation and order independence across mixed @id / collective-fragment candidates
    const ev = { source: "json-ld", sourcePath: "script[0]", scope: "byline" as const, confidence: "high" as const };
    const teamCandidates: AuthorCandidate[] = [
      {
        profile: { name: "Alice" },
        identity: "https://example.com/team#alice",
        identityKind: "jsonld-id",
        primary: true,
        evidence: { name: ev },
      },
      {
        profile: { name: "Alice" },
        identity: "_:a1",
        identityKind: "jsonld-id",
        primary: true,
        evidence: { name: ev },
      },
      {
        profile: { name: "Alice" },
        identity: "_:a2",
        identityKind: "jsonld-id",
        primary: true,
        evidence: { name: ev },
      },
    ];
    const teamMatcher = identityIndex(teamCandidates, "https://example.com/story");
    for (let i = 0; i < teamCandidates.length; i++) {
      for (let j = 0; j < teamCandidates.length; j++) {
        expect(teamMatcher(teamCandidates[i]!, teamCandidates[j]!)).toBe(i === j);
      }
    }

    const mixedTeamAndProfile: AuthorCandidate[] = [
      {
        profile: { name: "Alice" },
        identity: "_:alice",
        identityKind: "jsonld-id",
        profileIdentity: "https://example.com/authors/alice",
        primary: true,
        evidence: { name: ev },
      },
      {
        profile: { name: "Alice" },
        identity: "_:alice",
        identityKind: "jsonld-id",
        profileIdentity: "https://example.com/authors/alice",
        primary: true,
        evidence: { name: ev },
      },
      {
        profile: { name: "Alice" },
        identity: "https://example.com/team#alice",
        identityKind: "jsonld-id",
        primary: true,
        evidence: { name: ev },
      },
    ];
    for (const ordered of [mixedTeamAndProfile, [...mixedTeamAndProfile].reverse()]) {
      const m = identityIndex(ordered, "https://example.com/story");
      expect(m(mixedTeamAndProfile[0]!, mixedTeamAndProfile[1]!)).toBe(true);
      expect(m(mixedTeamAndProfile[1]!, mixedTeamAndProfile[0]!)).toBe(true);
      expect(m(mixedTeamAndProfile[0]!, mixedTeamAndProfile[2]!)).toBe(false);
      expect(m(mixedTeamAndProfile[2]!, mixedTeamAndProfile[0]!)).toBe(false);
      expect(m(mixedTeamAndProfile[1]!, mixedTeamAndProfile[2]!)).toBe(false);
      expect(m(mixedTeamAndProfile[2]!, mixedTeamAndProfile[1]!)).toBe(false);
    }

    const distinctCaseBlankNodes = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: pageUrl,
        author: [
          { "@id": "_:alice", "@type": "Person", name: "Alice One", email: "lower@example.org" },
          { "@id": "_:Alice", "@type": "Person", name: "Alice Two", email: "upper@example.org" },
        ],
      }),
    });
    expect(distinctCaseBlankNodes.authors.map(({ email }) => email)).toEqual([
      "lower@example.org",
      "upper@example.org",
    ]);

    // Finding 5: URL-less _:alice co-authors (conflicted bypass + split unconflicted)
    const blankBypassAttempt = parseHtml({
      pageUrl,
      html:
        ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "NewsArticle", url: pageUrl, author: [{ "@id": "_:alice" }, { "@id": "_:bob" }] },
            { "@type": "Person", "@id": "_:alice", name: "Alice Reporter" },
            { "@type": "Person", "@id": "_:alice", url: "/authors/alice" },
            { "@type": "Person", "@id": "_:alice", url: "/authors/alice-2" },
            { "@type": "Person", "@id": "_:bob", name: "Bob Writer", url: "/authors/bob" },
          ],
        }) +
        `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/bob">Bob Writer</a></div>`,
    });
    expect(blankBypassAttempt.author.name).toBe("Unknown Author");
    expect(blankBypassAttempt.authors).toEqual([]);

    const blankSplitCoauthors = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: [{ "@id": "_:alice" }, { "@id": "_:bob" }] },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "alice@example.org" },
          { "@type": "Person", "@id": "_:alice", jobTitle: "Senior Reporter" },
          { "@type": "Person", "@id": "_:bob", name: "Bob Writer", email: "bob@example.org" },
        ],
      }),
    });
    expect(blankSplitCoauthors.authors).toHaveLength(2);
    expect(blankSplitCoauthors.authors[0]).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });
    expect(blankSplitCoauthors.authors[1]).toMatchObject({ name: "Bob Writer", email: "bob@example.org" });
    expect(
      blankSplitCoauthors.provenance.some(({ field, entity }) => field.startsWith("authors[") && entity !== undefined),
    ).toBe(false);

    // Finding 6: canonical AMP root fragments & nested collective directory segments
    const ampCanonicalRootFragments = parseHtml({
      pageUrl: "https://amp.example.com/2026/story",
      html:
        `<link rel="canonical" href="https://www.example.com/2026/story">` +
        ld({
          "@type": "NewsArticle",
          url: "https://www.example.com/2026/story",
          author: [
            {
              "@type": "Person",
              name: "Alex Smith",
              url: "https://www.example.com/#alex-1",
              email: "alex1@example.com",
            },
            {
              "@type": "Person",
              name: "Alex Smith",
              url: "https://www.example.com/#alex-2",
              email: "alex2@example.com",
            },
          ],
        }),
    });
    expect(ampCanonicalRootFragments.authors.map(({ email }) => email)).toEqual([
      "alex1@example.com",
      "alex2@example.com",
    ]);

    const nestedTeamFragments = parseHtml({
      pageUrl: "https://example.com/story",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/story",
        author: [
          { "@type": "Person", name: "Alex Smith", url: "/authors/team#alex-1", email: "alex1@example.com" },
          { "@type": "Person", name: "Alex Smith", url: "/authors/team#alex-2", email: "alex2@example.com" },
        ],
      }),
    });
    expect(nestedTeamFragments.authors.map(({ email }) => email)).toEqual(["alex1@example.com", "alex2@example.com"]);
  });

  test("preserves URL-less non-HTTP @id cross-source merges, blank-node script scoping, and queryless page scope", () => {
    const pageUrl = "https://www.publisher.example/story";
    const ld = (obj: object) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
    const nextData = (pageProps: object) =>
      `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps } })}</script>`;

    // f1a: URL-less _:alice merges with DOM author link
    const f1a = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "alice@example.org" },
        }) +
        `<div class="byline"><a href="/authors/alice">Alice Reporter</a><span class="designation">Staff Writer</span></div>`,
    });
    expect(f1a.author).toMatchObject({
      name: "Alice Reporter",
      slug: "alice",
      designation: "Staff Writer",
      email: "alice@example.org",
    });
    expect(f1a.review).toEqual([]);

    // f1b: URL-less non-HTTP @id merges with Next.js CMS ID
    const f1b = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "urn:author:alice", name: "Alice Reporter", email: "alice@example.org" },
        }) + nextData({ author: { id: 42, name: "Alice Reporter", bio: "Hydration bio" } }),
    });
    expect(f1b.author).toMatchObject({
      name: "Alice Reporter",
      id: 42,
      bio: "Hydration bio",
      email: "alice@example.org",
    });
    expect(f1b.review).toEqual([]);

    // f1c: URL-less _:alice in ProfilePage merges with DOM heading
    const f1c = parseHtml({
      pageUrl: "https://www.publisher.example/authors/alice",
      html: `${ld({
        "@type": "ProfilePage",
        mainEntity: { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "alice@example.org" },
      })}<h1>Alice Reporter</h1>`,
    });
    expect(f1c.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(f1c.review).toEqual([]);

    // f1d: URL-less _:alice + _:bob co-authors agree with DOM co-authors
    const f1d = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: [
            { "@type": "Person", "@id": "_:alice", name: "Alice Reporter" },
            { "@type": "Person", "@id": "_:bob", name: "Bob Writer" },
          ],
        }) +
        `<div class="byline"><a href="/authors/alice">Alice Reporter</a> and <a href="/authors/bob">Bob Writer</a></div>`,
    });
    expect(f1d.authors.map(({ name, slug }) => [name, slug])).toEqual([
      ["Alice Reporter", "alice"],
      ["Bob Writer", "bob"],
    ]);

    // f1e: second JSON-LD script block merges without fabricating duplicate co-authors
    const f1e = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "alice@example.org" },
        }) +
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", jobTitle: "Senior Reporter" },
        }),
    });
    expect(f1e.author).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });
    expect(f1e.authors).toHaveLength(1);
    expect(f1e.review).toEqual([]);

    // Split URL-less _:alice with nameless fragment coalesces cleanly
    const splitUrlLessNameless = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "_:alice" } },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "alice@example.org" },
          { "@id": "_:alice", jobTitle: "Senior Reporter" },
        ],
      }),
    });
    expect(splitUrlLessNameless.author).toMatchObject({
      name: "Alice Reporter",
      email: "alice@example.org",
      designation: "Senior Reporter",
    });
    expect(splitUrlLessNameless.authors).toHaveLength(1);
    expect(splitUrlLessNameless.review).toEqual([]);

    // Split URL-less _:alice with self-conflicting email reports conflicting_value (and nameless conflict is quarantined)
    const splitUrlLessConflictEmail = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "_:alice" } },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "one@example.org" },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "two@example.org" },
        ],
      }),
    });
    expect(splitUrlLessConflictEmail.author.name).toBe("Alice Reporter");
    expect(splitUrlLessConflictEmail.author.email).toBeUndefined();
    expect(splitUrlLessConflictEmail.author.emails?.sort()).toEqual(["one@example.org", "two@example.org"]);
    expect(splitUrlLessConflictEmail.review.some(({ reason }) => reason === "conflicting_value")).toBe(true);

    const splitUrlLessConflictNameless = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "_:alice" } },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "one@example.org" },
          { "@type": "Person", "@id": "_:alice", email: "two@example.org" },
        ],
      }),
    });
    expect(splitUrlLessConflictNameless.author.name).toBe("Alice Reporter");
    expect(splitUrlLessConflictNameless.author.email).toBeUndefined();
    expect(splitUrlLessConflictNameless.author.emails?.sort()).toEqual(["one@example.org", "two@example.org"]);
    expect(
      splitUrlLessConflictNameless.review.some(
        ({ reason, provenance }) =>
          reason === "conflicting_value" && provenance.some(({ value }) => value === "two@example.org"),
      ),
    ).toBe(true);

    const splitUrlLessCoauthorConflictEmail = parseHtml({
      pageUrl,
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: [{ "@id": "_:alice" }, { "@id": "_:bob" }] },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "a1@example.org" },
          { "@type": "Person", "@id": "_:alice", name: "Alice Reporter", email: "a2@example.org" },
          { "@type": "Person", "@id": "_:bob", name: "Bob Writer", email: "bob@example.org" },
        ],
      })}<div class="byline">By Alice Reporter and Bob Writer</div>`,
    });
    expect(splitUrlLessCoauthorConflictEmail.author.name).toBe("Unknown Author");
    expect(splitUrlLessCoauthorConflictEmail.authors).toHaveLength(2);
    expect(splitUrlLessCoauthorConflictEmail.authors[0]?.name).toBe("Alice Reporter");
    expect(splitUrlLessCoauthorConflictEmail.authors[0]?.email).toBeUndefined();
    expect(splitUrlLessCoauthorConflictEmail.authors[0]?.emails?.sort()).toEqual(["a1@example.org", "a2@example.org"]);
    expect(splitUrlLessCoauthorConflictEmail.authors[1]).toMatchObject({
      name: "Bob Writer",
      email: "bob@example.org",
    });
    expect(splitUrlLessCoauthorConflictEmail.review.some(({ reason }) => reason === "conflicting_value")).toBe(true);

    const splitUrlLessCoauthorConflictName = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: [{ "@id": "_:alice" }, { "@id": "_:bob" }] },
          { "@type": "Person", "@id": "_:alice", name: "Alice One", email: "a1@example.org" },
          { "@type": "Person", "@id": "_:alice", name: "Alice Two", email: "a2@example.org" },
          { "@type": "Person", "@id": "_:bob", name: "Bob Writer", email: "bob@example.org" },
        ],
      }),
    });
    expect(splitUrlLessCoauthorConflictName.authors).toEqual([]);

    // Split URL-less _:alice with self-conflicting names rejects co-author promotion
    const splitUrlLessConflictName = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "_:alice" } },
          { "@type": "Person", "@id": "_:alice", name: "Alice One", email: "one@example.org" },
          { "@type": "Person", "@id": "_:alice", name: "Alice Two", email: "two@example.org" },
        ],
      }),
    });
    expect(splitUrlLessConflictName.author.name).toBe("Unknown Author");
    expect(splitUrlLessConflictName.authors).toEqual([]);
    expect(splitUrlLessConflictName.review.some(({ reason }) => reason === "ambiguous_identity")).toBe(true);

    // f2: _:b0 scoped per script + Organization URL ignored for shared @id
    const f2PersonAndOrg = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "_:b0", name: "Alice Reporter", email: "alice@example.org" },
        }) + ld({ "@type": "Organization", "@id": "_:b0", name: "Daily News", url: "https://daily.example/about" }),
    });
    expect(f2PersonAndOrg.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(f2PersonAndOrg.author.slug).toBeUndefined();
    expect(f2PersonAndOrg.review).toEqual([]);

    const f2TwoPersons = parseHtml({
      pageUrl,
      html:
        ld({
          "@type": "NewsArticle",
          url: pageUrl,
          author: { "@type": "Person", "@id": "_:b0", name: "Alice Reporter", email: "alice@example.org" },
        }) + ld({ "@type": "Person", "@id": "_:b0", name: "Bob Writer", url: "/authors/bob" }),
    });
    expect(f2TwoPersons.author).toMatchObject({ name: "Alice Reporter", email: "alice@example.org" });
    expect(f2TwoPersons.review.map(({ reason, author }) => [reason, author.name])).toEqual([
      ["different_identity", "Bob Writer"],
    ]);

    const f2SameScriptUrnOrg = parseHtml({
      pageUrl,
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: pageUrl, author: { "@id": "urn:shared:1" } },
          {
            "@type": "Person",
            "@id": "urn:shared:1",
            name: "Alice Reporter",
            url: "/authors/alice",
            email: "alice@example.org",
          },
          { "@type": "Organization", "@id": "urn:shared:1", name: "Daily News", url: "https://daily.example/about" },
        ],
      }),
    });
    expect(f2SameScriptUrnOrg.author).toMatchObject({
      name: "Alice Reporter",
      slug: "alice",
      email: "alice@example.org",
    });
    expect(f2SameScriptUrnOrg.review).toEqual([]);

    // f3: ?amp=1 article without canonical matches queryless fragment co-authors while preserving query-routed profile URLs
    const f3 = parseHtml({
      pageUrl: "https://example.com/2026/story?amp=1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/2026/story?amp=1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/2026/story#alex-1",
            name: "Alex Smith",
            email: "a1@example.com",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/2026/story#alex-2",
            name: "Alex Smith",
            email: "a2@example.com",
          },
        ],
      }),
    });
    expect(f3.authors.map(({ email }) => email)).toEqual(["a1@example.com", "a2@example.com"]);

    const queryProfileContext = createPageContext(
      parseHTML("<html></html>").document,
      "<html></html>",
      "https://example.com/index.php?p=123",
      DEFAULT_LIMITS,
    );
    expect(isIndividualProfileUrl("https://example.com/index.php?author=42#bio", queryProfileContext)).toBe(true);

    const paginatedAuthorContext = createPageContext(
      parseHTML("<html></html>").document,
      "<html></html>",
      "https://example.com/authors/alice?page=2",
      DEFAULT_LIMITS,
    );
    expect(isIndividualProfileUrl("https://example.com/authors/alice#bio", paginatedAuthorContext)).toBe(true);

    // Root query-routed author URLs (/?author=42#bio) remain individual profile URLs while bare same-host homepages stay rejected
    const rootQueryReconcile = parseHtml({
      pageUrl: "https://example.com/?p=123",
      html: `${ld({
        "@type": "NewsArticle",
        url: "https://example.com/?p=123",
        author: { "@type": "Person", name: "Alice Reporter", url: "https://example.com/?author=42#bio" },
      })}<a rel="author" href="https://example.com/?author=42">Alice Reporter</a>`,
    });
    expect(rootQueryReconcile.author.name).toBe("Alice Reporter");
    expect(rootQueryReconcile.authors).toHaveLength(1);
    expect(rootQueryReconcile.review).toEqual([]);

    const rootQueryCoauthorGuard = parseHtml({
      pageUrl: "https://example.com/?p=123",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/?p=123",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42#a1",
            name: "Alex Smith",
            email: "a1@example.com",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42#a2",
            name: "Alex Smith",
            email: "a2@example.com",
          },
        ],
      }),
    });
    expect(rootQueryCoauthorGuard.authors).toEqual([]);

    const rootQueryContext = createPageContext(
      parseHTML("<html></html>").document,
      "<html></html>",
      "https://example.com/?p=123",
      DEFAULT_LIMITS,
    );
    expect(isIndividualProfileUrl("https://example.com/?author=42#bio", rootQueryContext)).toBe(true);
    expect(isIndividualProfileUrl("https://example.com/?p=123#alex-1", rootQueryContext)).toBe(false);
    expect(isIndividualProfileUrl("https://example.com/#alex-1", rootQueryContext)).toBe(false);

    // Fragmentless non-profile URLs (pageUrl, homepage, /team) must not mask fragment-@id profile conflicts
    const withPageUrlMask = parseHtml({
      pageUrl: "https://example.com/?p=123",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/?p=123",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42#a1",
            name: "Alex Smith",
            url: "https://example.com/?p=123",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42#a2",
            name: "Alex Smith",
            url: "https://example.com/?p=123",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(withPageUrlMask.authors).toEqual([]);

    const withHomepageMask = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a1",
            name: "Alex Smith",
            url: "https://example.com/",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a2",
            name: "Alex Smith",
            url: "https://example.com/",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(withHomepageMask.authors).toEqual([]);

    const withTeamMask = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a1",
            name: "Alex Smith",
            url: "https://example.com/team",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a2",
            name: "Alex Smith",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(withTeamMask.authors).toEqual([]);

    const collectiveIdWithCollectiveUrl = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/team#person-1",
            name: "Alex Smith",
            url: "https://example.com/team",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/team#person-2",
            name: "Alex Smith",
            url: "https://example.com/team",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(collectiveIdWithCollectiveUrl.authors.map(({ email }) => email)).toEqual([
      "a1@example.org",
      "a2@example.org",
    ]);

    // Fragmentless individual @id + non-profile url must not bypass co-author conflict guard or break DOM reconciliation
    for (const nonProfileUrl of [
      "https://example.com/team",
      "https://example.com/",
      "https://example.com/news/story-1",
    ]) {
      const coauthorConflict = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: ld({
          "@type": "NewsArticle",
          url: "https://example.com/news/story-1",
          author: [
            {
              "@type": "Person",
              "@id": "https://example.com/authors/alex",
              name: "Alex Smith",
              url: nonProfileUrl,
              email: "a1@example.org",
            },
            {
              "@type": "Person",
              "@id": "https://example.com/authors/alex#a2",
              name: "Alex Smith",
              url: nonProfileUrl,
              email: "a2@example.org",
            },
          ],
        }),
      });
      expect(coauthorConflict.authors).toEqual([]);

      const domReconcile = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: `${ld({
          "@type": "NewsArticle",
          url: "https://example.com/news/story-1",
          author: {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            name: "Alex Smith",
            url: nonProfileUrl,
            email: "alex@example.org",
          },
        })}<div class="byline"><a rel="author" href="https://example.com/authors/alex">Alex Smith</a></div>`,
      });
      expect(domReconcile.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
      expect(domReconcile.authors).toHaveLength(1);
      if (nonProfileUrl === "https://example.com/") {
        expect(domReconcile.author.slug).toBe("alex");
        expect(domReconcile.review).toEqual([]);
      } else {
        expect(domReconcile.review.every(({ reason }) => reason === "conflicting_value")).toBe(true);
      }
    }

    const rootQueryFragmentlessMask = parseHtml({
      pageUrl: "https://example.com/?p=123",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/?p=123",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42",
            name: "Alex Smith",
            url: "https://example.com/?p=123",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/?author=42#a2",
            name: "Alex Smith",
            url: "https://example.com/?p=123",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(rootQueryFragmentlessMask.authors).toEqual([]);

    const opaqueIdIndividualUrlOverride = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: {
          "@type": "Person",
          "@id": "https://example.com/entities/42",
          name: "Alex Smith",
          url: "https://example.com/authors/alex",
          email: "alex@example.org",
        },
      })}<div class="byline"><a rel="author" href="https://example.com/authors/alex">Alex Smith</a></div>`,
    });
    expect(opaqueIdIndividualUrlOverride.author).toMatchObject({
      name: "Alex Smith",
      slug: "alex",
      email: "alex@example.org",
    });
    expect(opaqueIdIndividualUrlOverride.review).toEqual([]);

    // ProfilePage and paginated ProfilePage with opaque @id + url === pageUrl reconcile across sources
    for (const [pageUrl, id, profileUrl] of [
      ["https://example.com/columnists/alex", "https://example.com/entities/42", "https://example.com/columnists/alex"],
      ["https://example.com/?author=42", "https://example.com/entities/42", "https://example.com/?author=42"],
      ["https://alexsmith.com/", "https://alexsmith.com/entities/me", "https://alexsmith.com/"],
      [
        "https://example.com/columnists/alex?page=2",
        "https://example.com/entities/42",
        "https://example.com/columnists/alex",
      ],
    ] as const) {
      const profileRes = parseHtml({
        pageUrl,
        html: `${ld({
          "@type": "ProfilePage",
          mainEntity: { "@type": "Person", "@id": id, name: "Alex Smith", url: profileUrl, email: "alex@example.org" },
        })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { pageProps: { author: { name: "Alex Smith", url: profileUrl, bio: "Senior Columnist" } } },
        })}</script>`,
      });
      expect(profileRes.author).toMatchObject({
        name: "Alex Smith",
        email: "alex@example.org",
        bio: "Senior Columnist",
      });
      expect(profileRes.authors).toHaveLength(1);
      expect(profileRes.review).toEqual([]);
    }

    // Fragmentless @id + explicit individual url vs fragment @id on the same base rejects co-author promotion in either order
    const baseAndFragmentPair = [
      {
        "@type": "Person",
        "@id": "https://example.com/authors/alex",
        name: "Alex Smith",
        url: "https://example.com/profiles/alex-1",
        email: "a1@example.org",
      },
      {
        "@type": "Person",
        "@id": "https://example.com/authors/alex#a2",
        name: "Alex Smith",
        url: "https://example.com/team",
        email: "a2@example.org",
      },
    ];
    for (const ordered of [baseAndFragmentPair, [...baseAndFragmentPair].reverse()]) {
      const res = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: ld({ "@type": "NewsArticle", url: "https://example.com/news/story-1", author: ordered }),
      });
      expect(res.authors).toEqual([]);
    }

    const swappedExplicitOnFragment = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a1",
            name: "Alex Smith",
            url: "https://example.com/profiles/alex-1",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            name: "Alex Smith",
            url: "https://example.com/team",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(swappedExplicitOnFragment.authors).toEqual([]);

    const distinctExplicitOnSharedFragmentBase = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a1",
            name: "Alex Smith",
            url: "https://example.com/profiles/alex-1",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex#a2",
            name: "Alex Smith",
            url: "https://example.com/profiles/alex-2",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(distinctExplicitOnSharedFragmentBase.authors.map(({ email }) => email)).toEqual([
      "a1@example.org",
      "a2@example.org",
    ]);

    // Split fragment @id (and blank node) combining /team and /authors/alex does not trigger hasConflictedGraph
    for (const splitId of ["https://example.com/authors/alex#person", "_:alex"]) {
      const splitRes = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/news/story-1",
              author: { "@type": "Person", "@id": splitId, name: "Alex Smith", url: "https://example.com/team" },
            },
            { "@type": "Person", "@id": splitId, url: "https://example.com/authors/alex", email: "alex@example.org" },
          ],
        }),
      });
      expect(splitRes.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
      expect(splitRes.authors).toHaveLength(1);
      expect(splitRes.review.every(({ reason }) => reason === "conflicting_value")).toBe(true);
    }

    // Collective directory pages (/team) never become individual profile URLs even with allowPageUrl
    const teamSplit = parseHtml({
      pageUrl: "https://example.com/team",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "https://example.com/authors/alex" } },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            name: "Alex Smith",
            url: "https://example.com/team",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            url: "https://example.com/authors/alex",
            email: "alex@example.org",
          },
        ],
      }),
    });
    expect(teamSplit.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
    expect(teamSplit.authors).toHaveLength(1);

    const teamNoMerge = parseHtml({
      pageUrl: "https://example.com/team",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "#alice",
        name: "Alice Doe",
        url: "https://example.com/team",
        email: "alice@example.org",
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: { author: { name: "Alice Doe", url: "https://example.com/team", bio: "Merged via /team" } },
        },
      })}</script>`,
    });
    expect(teamNoMerge.author.email).toBeUndefined();
    expect(teamNoMerge.review.map(({ reason, author }) => [reason, author.email])).toEqual([
      ["different_identity", "alice@example.org"],
    ]);

    const teamProfilePageNoMerge = parseHtml({
      pageUrl: "https://example.com/team",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "ProfilePage",
        mainEntity: {
          "@type": "Person",
          "@id": "#alice",
          name: "Alice Doe",
          url: "https://example.com/team",
          email: "alice@example.org",
        },
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: { author: { name: "Alice Doe", url: "https://example.com/team", bio: "Merged via /team" } },
        },
      })}</script>`,
    });
    expect(teamProfilePageNoMerge.author.name).toBe("Unknown Author");
    expect(teamProfilePageNoMerge.author.bio).toBeUndefined();

    // Query-routed root profile pages (/?author=42) do not treat bare homepage / as a profile URL
    const rootQuerySplit = parseHtml({
      pageUrl: "https://example.com/?author=42",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "https://example.com/entities/42" } },
          {
            "@type": "Person",
            "@id": "https://example.com/entities/42",
            name: "Alex Smith",
            url: "https://example.com/?author=42",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/entities/42",
            url: "https://example.com/",
            email: "alex@example.org",
          },
        ],
      }),
    });
    expect(rootQuerySplit.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
    expect(rootQuerySplit.authors).toHaveLength(1);

    // Root Person on an isAuthorProfileUrl page with a custom canonical URL retains profile reconciliation
    const authorCanonicalCustom = parseHtml({
      pageUrl: "https://example.com/author/alex",
      html: `<link rel="canonical" href="https://example.com/columnists/alex">${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "#alex",
        name: "Alex Smith",
        url: "https://example.com/columnists/alex",
        email: "alex@example.org",
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            author: { name: "Alex Smith", url: "https://example.com/columnists/alex", bio: "Senior Columnist" },
          },
        },
      })}</script>`,
    });
    expect(authorCanonicalCustom.author).toMatchObject({
      name: "Alex Smith",
      email: "alex@example.org",
      bio: "Senior Columnist",
    });
    expect(authorCanonicalCustom.authors).toHaveLength(1);
    expect(authorCanonicalCustom.review).toEqual([]);

    // Path-paginated collective directory URLs (/team/page/2) are rejected like /team
    const teamPage2Split = parseHtml({
      pageUrl: "https://example.com/team/page/2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "https://example.com/authors/alex" } },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            name: "Alex Smith",
            url: "https://example.com/team/page/2",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alex",
            url: "https://example.com/authors/alex",
            email: "alex@example.org",
          },
        ],
      }),
    });
    expect(teamPage2Split.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org" });
    expect(teamPage2Split.authors).toHaveLength(1);

    const teamPage2NoMerge = parseHtml({
      pageUrl: "https://example.com/team/page/2",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "#alice",
        name: "Alice Doe",
        url: "https://example.com/team/page/2",
        email: "alice@example.org",
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { author: { name: "Alice Doe", url: "https://example.com/team/page/2", bio: "Merged" } } },
      })}</script>`,
    });
    expect(teamPage2NoMerge.author.email).toBeUndefined();
    expect(teamPage2NoMerge.review.map(({ reason, author }) => [reason, author.email])).toEqual([
      ["different_identity", "alice@example.org"],
    ]);

    const teamPage2Coauthors = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/team/page/2#p1",
            name: "Alex Smith",
            url: "https://example.com/team/page/2",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/team/page/2#p2",
            name: "Alex Smith",
            url: "https://example.com/team/page/2",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(teamPage2Coauthors.authors.map(({ email }) => email)).toEqual(["a1@example.org", "a2@example.org"]);

    // ProfilePage scope is never clobbered by a following Article regardless of @graph order
    const graphNodes: Record<string, unknown> = {
      ProfilePage: { "@type": "ProfilePage", mainEntity: { "@id": "#alex" } },
      Person: {
        "@type": "Person",
        "@id": "#alex",
        name: "Alex Smith",
        url: "https://example.com/columnists/alex",
        email: "alex@example.org",
      },
      Article: { "@type": "Article", headline: "A Column", author: { "@id": "#alex" } },
    };
    for (const order of ["ProfilePage,Person,Article", "Person,ProfilePage,Article", "Person,Article,ProfilePage"]) {
      const res = parseHtml({
        pageUrl: "https://example.com/columnists/alex",
        html: `${ld({ "@context": "https://schema.org", "@graph": order.split(",").map((k) => graphNodes[k]) })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
          {
            props: {
              pageProps: {
                author: { name: "Alex Smith", url: "https://example.com/columnists/alex", bio: "Senior Columnist" },
              },
            },
          },
        )}</script>`,
      });
      expect(res.author).toMatchObject({ name: "Alex Smith", email: "alex@example.org", bio: "Senior Columnist" });
      expect(res.review).toEqual([]);
    }

    // hasConflictingExactIdentity honors allowPageUrl on isAuthorProfileUrl pages with custom canonical URLs
    for (const ids of [
      ["https://example.com/columnists/alex#a1", "https://example.com/columnists/alex#a2"],
      ["urn:author:1", "urn:author:2"],
    ] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/author/alex",
        html: `<link rel="canonical" href="https://example.com/columnists/alex">${ld({
          "@type": "NewsArticle",
          url: "https://example.com/author/alex",
          author: [
            {
              "@type": "Person",
              "@id": ids[0],
              name: "Alex Smith",
              url: "https://example.com/columnists/alex",
              email: "a1@example.org",
            },
            {
              "@type": "Person",
              "@id": ids[1],
              name: "Alex Smith",
              url: "https://example.com/columnists/alex",
              email: "a2@example.org",
            },
          ],
        })}`,
      });
      expect(res.authors).toEqual([]);
    }

    // Paginated query-root URL (/page/2?author=1) does not leak queryless /page/2 into pageUrls
    const paginatedQueryRoot = parseHtml({
      pageUrl: "https://example.com/page/2?author=1",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Doe",
            url: "https://example.com/page/2",
            email: "alice@example.org",
          },
        ],
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { author: { name: "Alice Doe", url: "https://example.com/page/2", bio: "Wrong merge" } } },
      })}</script>`,
    });
    expect(paginatedQueryRoot.author.name).toBe("Unknown Author");
    expect(paginatedQueryRoot.review).toHaveLength(2);

    // Paginated article with query string (/news/story-1/page/2?sort=asc) includes unpaginated-with-query in pageUrls
    const paginatedQueryCoauthors = parseHtml({
      pageUrl: "https://example.com/news/story-1/page/2?sort=asc",
      html: ld({
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1/page/2?sort=asc",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/news/story-1?sort=asc#a1",
            name: "Alex Smith",
            url: "https://example.com/news/story-1?sort=asc",
            email: "a1@example.org",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/news/story-1?sort=asc#a2",
            name: "Alex Smith",
            url: "https://example.com/news/story-1?sort=asc",
            email: "a2@example.org",
          },
        ],
      }),
    });
    expect(paginatedQueryCoauthors.authors.map(({ email }) => email)).toEqual(["a1@example.org", "a2@example.org"]);

    const paginatedQueryNoMerge = parseHtml({
      pageUrl: "https://example.com/news/story-1/page/2?sort=asc",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1/page/2?sort=asc",
        author: {
          "@type": "Person",
          "@id": "#alice",
          name: "Alice Doe",
          url: "https://example.com/news/story-1?sort=asc",
          email: "alice@example.org",
        },
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            article: {
              author: { name: "Alice Doe", url: "https://example.com/news/story-1?sort=asc", bio: "Wrong merge" },
            },
          },
        },
      })}</script>`,
    });
    expect(paginatedQueryNoMerge.author.name).toBe("Unknown Author");
    expect(paginatedQueryNoMerge.review).toHaveLength(2);

    // Fragmentless non-profile HTTP @ids must not slug-bridge to CMS IDs or merge with hydration on non-profile URLs
    const nonProfileIdCmsNoBridge = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: {
          "@type": "Person",
          "@id": "https://example.com/news/story-1",
          name: "Alice Doe",
          url: "https://example.com/news/story-1",
          email: "alice@example.org",
        },
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            article: { author: { name: "Alice Doe", id: 42, slug: "story-1", bio: "Wrong CMS merge" } },
          },
        },
      })}</script>`,
    });
    expect(nonProfileIdCmsNoBridge.author.name).toBe("Unknown Author");
    expect(nonProfileIdCmsNoBridge.review).toHaveLength(2);

    const nonProfileIdPaginatedRootNoMerge = parseHtml({
      pageUrl: "https://example.com/page/2?author=1",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "https://example.com/page/2" } },
          {
            "@type": "Person",
            "@id": "https://example.com/page/2",
            name: "Alice Doe",
            url: "https://example.com/page/2",
            email: "alice@example.org",
          },
        ],
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { author: { name: "Alice Doe", url: "https://example.com/page/2", bio: "Wrong merge" } } },
      })}</script>`,
    });
    expect(nonProfileIdPaginatedRootNoMerge.author.name).toBe("Unknown Author");
    expect(nonProfileIdPaginatedRootNoMerge.review).toHaveLength(2);

    // Queryless paginated root ProfilePage (/page/2) reconciles with unpaginated homepage url (/)
    const paginatedRootProfile = parseHtml({
      pageUrl: "https://example.com/page/2",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Doe",
            url: "https://example.com/",
            email: "alice@example.org",
          },
        ],
      })}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { author: { name: "Alice Doe", url: "https://example.com/", bio: "Personal blog" } } },
      })}</script>`,
    });
    expect(paginatedRootProfile.author).toMatchObject({
      name: "Alice Doe",
      email: "alice@example.org",
      bio: "Personal blog",
    });
    expect(paginatedRootProfile.review).toEqual([]);

    // Rejected non-profile entity.url must not populate slug or falsely bridge to CMS authors
    const nextPayload = (pageProps: unknown) =>
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script>`;
    const splitRejectedSlugNoBridge = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://example.com/news/story-1", author: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Doe",
            url: "https://example.com/team",
            email: "alice@example.org",
          },
          { "@type": "Person", "@id": "#alice", url: "https://example.com/authors/alice" },
        ],
      })}${nextPayload({
        article: { author: { name: "Alice Doe", id: 99, slug: "team", bio: "Wrong CMS merge" } },
      })}`,
    });
    expect(splitRejectedSlugNoBridge.author.name).toBe("Unknown Author");
    expect(splitRejectedSlugNoBridge.review).toHaveLength(2);

    const idFallbackRejectedSlugNoBridge = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: {
          "@type": "Person",
          "@id": "https://example.com/authors/alice",
          name: "Alice Doe",
          url: "https://example.com/news/story-1",
          email: "alice@example.org",
        },
      })}${nextPayload({
        article: { author: { name: "Alice Doe", id: 42, slug: "story-1", bio: "Wrong CMS merge" } },
      })}`,
    });
    expect(idFallbackRejectedSlugNoBridge.author.name).toBe("Unknown Author");
    expect(idFallbackRejectedSlugNoBridge.review).toHaveLength(2);

    const idFallbackRealSlugBridge = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/news/story-1",
        author: {
          "@type": "Person",
          "@id": "https://example.com/authors/alice",
          name: "Alice Doe",
          url: "https://example.com/team",
          email: "alice@example.org",
        },
      })}${nextPayload({
        article: { author: { name: "Alice Doe", id: 42, slug: "alice", bio: "Real Alice Bio" } },
      })}`,
    });
    expect(idFallbackRealSlugBridge.author).toMatchObject({
      name: "Alice Doe",
      id: 42,
      slug: "alice",
      bio: "Real Alice Bio",
      email: "alice@example.org",
    });
    expect(idFallbackRealSlugBridge.review).toEqual([]);

    // Standalone root Person with fragmentless @id === pageUrl (without url) reconciles on non-/author/ pages
    for (const rootPageUrl of [
      "https://alice.example/",
      "https://example.com/about-alice",
      "https://example.com/?author=1",
    ]) {
      const rootIdRes = parseHtml({
        pageUrl: rootPageUrl,
        html: `${ld({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": rootPageUrl,
          name: "Alice Doe",
          email: "alice@example.org",
        })}${nextPayload({
          author: { name: "Alice Doe", url: rootPageUrl, bio: "Personal profile" },
        })}`,
      });
      expect(rootIdRes.author).toMatchObject({
        name: "Alice Doe",
        email: "alice@example.org",
        bio: "Personal profile",
      });
      expect(rootIdRes.review).toEqual([]);
    }

    // Bare @id="#" and @id=pageUrl on non-author roles (reviewedBy), authorless articles, or /team never override bylines
    for (const id of ["#", "https://example.com/news/story-1"]) {
      const reviewerWithByline = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: `<article><span class="byline">Bob Writer</span></article>${ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://example.com/news/story-1",
          headline: "Story",
          reviewedBy: { "@type": "Person", "@id": id, name: "Alice Reviewer", email: "alice@example.org" },
        })}`,
      });
      expect(reviewerWithByline.author.name).toBe("Bob Writer");

      const reviewerAlone = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://example.com/news/story-1",
          headline: "Story",
          reviewedBy: { "@type": "Person", "@id": id, name: "Alice Reviewer", email: "alice@example.org" },
        }),
      });
      expect(reviewerAlone.author.name).toBe("Unknown Author");
    }

    const authorlessArticleWithRootPerson = parseHtml({
      pageUrl: "https://example.com/news/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://example.com/news/story-1", headline: "Story" },
          {
            "@type": "Person",
            "@id": "https://example.com/news/story-1",
            name: "Alice Doe",
            email: "alice@example.org",
          },
        ],
      })}${nextPayload({
        article: { author: { name: "Bob Writer", url: "https://example.com/authors/bob" } },
      })}`,
    });
    expect(authorlessArticleWithRootPerson.author.name).toBe("Bob Writer");

    const collectiveTeamByline = parseHtml({
      pageUrl: "https://example.com/team",
      html: `<article><span class="byline">Bob Writer</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "https://example.com/team",
        name: "Alice Team",
      })}`,
    });
    expect(collectiveTeamByline.author.name).toBe("Bob Writer");

    // Paginated and query-suffixed standalone root Person pages reconcile across sources by @id or url
    for (const [paginatedPageUrl, profileUrl] of [
      ["https://alice.example/page/2", "https://alice.example/"],
      ["https://example.com/about-alice/page/2", "https://example.com/about-alice"],
      ["https://example.com/about-alice?sort=recent", "https://example.com/about-alice"],
      ["https://example.com/page/2?author=1", "https://example.com/?author=1"],
    ] as const) {
      const byId = parseHtml({
        pageUrl: paginatedPageUrl,
        html: `${ld({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": profileUrl,
          name: "Alice Doe",
          email: "alice@example.org",
        })}${nextPayload({ author: { name: "Alice Doe", url: profileUrl, bio: "Personal profile" } })}`,
      });
      expect(byId.author).toMatchObject({ name: "Alice Doe", email: "alice@example.org", bio: "Personal profile" });
      expect(byId.review).toEqual([]);

      const byUrl = parseHtml({
        pageUrl: paginatedPageUrl,
        html: `${ld({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": "#alice",
          url: profileUrl,
          name: "Alice Doe",
          email: "alice@example.org",
        })}${nextPayload({ author: { name: "Alice Doe", url: profileUrl, bio: "Personal profile" } })}`,
      });
      expect(byUrl.author).toMatchObject({ name: "Alice Doe", email: "alice@example.org", bio: "Personal profile" });
      expect(byUrl.review).toEqual([]);
    }

    // Standalone root Person with matching fragmentless @id and rejected collective url (/team) falls back to @id
    const rootIdWithCollectiveUrl = parseHtml({
      pageUrl: "https://alice.example/",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "https://alice.example/",
        url: "https://alice.example/team",
        name: "Alice Doe",
        email: "alice@example.org",
      })}${nextPayload({ author: { name: "Alice Doe", url: "https://alice.example/", bio: "Personal profile" } })}`,
    });
    expect(rootIdWithCollectiveUrl.author).toMatchObject({
      name: "Alice Doe",
      email: "alice@example.org",
      bio: "Personal profile",
    });
    expect(rootIdWithCollectiveUrl.review).toEqual([]);

    // Paginated and query-suffixed article pages recognize the unpaginated/queryless NewsArticle url via isPageScopeUrl
    for (const articlePageUrl of [
      "https://example.com/articles/story/page/2",
      "https://example.com/articles/story?sort=recent",
    ]) {
      const res = parseHtml({
        pageUrl: articlePageUrl,
        html: `<article><span class="byline">By Bob Writer</span></article>${ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/articles/story",
              headline: "A real story",
              author: { "@type": "Person", name: "Bob Writer", email: "bob@example.org" },
            },
            { "@type": "Person", "@id": "https://example.com/articles/story", name: "Alice Owner" },
          ],
        })}`,
      });
      expect(res.author.name).toBe("Bob Writer");
      expect(res.author.email).toBe("bob@example.org");
    }

    // Bare "#" @id stays distinct from fragmentless pageUrl @id across resolveId and candidateIdentity
    const rootWithBareHashReviewer = parseHtml({
      pageUrl: "https://alice.example/",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "https://alice.example/", name: "Alice Doe" },
          {
            "@type": "WebPage",
            url: "https://alice.example/",
            reviewedBy: { "@type": "Person", "@id": "#", name: "Carol Reviewer" },
          },
        ],
      }),
    });
    expect(rootWithBareHashReviewer.author.name).toBe("Alice Doe");

    const articleWithBareHashReviewer = parseHtml({
      pageUrl: "https://example.com/articles/story",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/articles/story",
        headline: "A real story",
        author: { "@type": "Person", "@id": "https://example.com/articles/story", name: "Alice Writer" },
        reviewedBy: { "@type": "Person", "@id": "#", name: "Carol Reviewer" },
      }),
    });
    expect(articleWithBareHashReviewer.author.name).toBe("Alice Writer");

    // Split root Person with explicit non-matching profile url matches single-object behavior and never overrides DOM byline
    const splitNonMatchingProfileUrl = parseHtml({
      pageUrl: "https://example.com/about",
      html: `<article><span class="byline">By Bob Writer</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "https://example.com/about", name: "Alice Doe" },
          { "@type": "Person", "@id": "https://example.com/about", url: "https://example.com/authors/alice" },
        ],
      })}`,
    });
    expect(splitNonMatchingProfileUrl.author.name).toBe("Bob Writer");

    // Confirming page-matching url on a split root Person on an author profile page preserves author extraction
    const splitConfirmingAuthorPage = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alice",
            name: "Alice Doe",
            url: "https://example.com/team",
          },
          { "@type": "Person", "@id": "https://example.com/authors/alice", url: "https://example.com/authors/alice" },
        ],
      }),
    });
    expect(splitConfirmingAuthorPage.author.name).toBe("Alice Doe");
    expect(splitConfirmingAuthorPage.review).toEqual([]);

    // Split root Person with explicit non-matching profile url matches single-object behavior even without a DOM byline
    const splitNonMatchingNoByline = parseHtml({
      pageUrl: "https://example.com/about",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "https://example.com/about", name: "Alice Doe" },
          { "@type": "Person", "@id": "https://example.com/about", url: "https://example.com/authors/alice" },
        ],
      }),
    });
    expect(splitNonMatchingNoByline.author.name).toBe("Unknown Author");

    // Query-routed article pages (?id=2) do not promote unrelated queryless index articles as current
    const queryRoutedTwoArticles = parseHtml({
      pageUrl: "https://example.com/article.php?id=2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/article.php?id=2",
            headline: "Story 2",
            author: { "@type": "Person", name: "Alice Real" },
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/article.php",
            headline: "All Articles",
            author: { "@type": "Person", name: "Bob Index" },
          },
        ],
      }),
    });
    expect(queryRoutedTwoArticles.author.name).toBe("Alice Real");

    const queryRoutedDomPlusIndex = parseHtml({
      pageUrl: "https://example.com/article.php?id=2",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/article.php",
        headline: "Featured Index",
        author: { "@type": "Person", name: "Bob Index" },
      })}`,
    });
    expect(queryRoutedDomPlusIndex.author.name).toBe("Alice Real");

    // Query-routed pages do not promote unrelated queryless Person url/@id or suppress exact root Person via queryless NewsArticle
    const queryRoutedPersonUrl = parseHtml({
      pageUrl: "https://example.com/article.php?id=2",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        url: "https://example.com/article.php",
        name: "Bob Index",
      })}`,
    });
    expect(queryRoutedPersonUrl.author.name).toBe("Alice Real");

    const queryRoutedProfilePair = parseHtml({
      pageUrl: "https://example.com/profile.php?id=2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", url: "https://example.com/profile.php?id=2", name: "Alice Real" },
          { "@type": "Person", url: "https://example.com/profile.php", name: "Bob Index" },
        ],
      }),
    });
    expect(queryRoutedProfilePair.author.name).toBe("Alice Real");

    const queryRoutedPersonId = parseHtml({
      pageUrl: "https://example.com/article.php?id=2",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        "@id": "https://example.com/article.php",
        name: "Bob Index",
      })}`,
    });
    expect(queryRoutedPersonId.author.name).toBe("Alice Real");

    const queryRoutedRootPersonPlusIndexArticle = parseHtml({
      pageUrl: "https://example.com/index.php?author=alice",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/index.php",
            headline: "Latest",
            author: { "@type": "Person", name: "Bob Index" },
          },
          {
            "@type": "Person",
            "@id": "https://example.com/index.php?author=alice",
            name: "Alice Real",
            email: "alice@example.org",
          },
        ],
      })}${nextPayload({
        author: { name: "Alice Real", url: "https://example.com/index.php?author=alice", bio: "Tech writer" },
      })}`,
    });
    expect(queryRoutedRootPersonPlusIndexArticle.author).toMatchObject({
      name: "Alice Real",
      email: "alice@example.org",
      bio: "Tech writer",
    });

    // Mixed content + view query params strip only view/numeric-page params and preserve routing params
    const mixedContentAndAmp = parseHtml({
      pageUrl: "https://example.com/article.php?id=2&amp=1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/article.php?id=2",
            headline: "Story 2",
            author: { "@type": "Person", name: "Alice Real", email: "alice@example.org" },
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/article.php",
            headline: "Index",
            author: { "@type": "Person", name: "Bob Index" },
          },
        ],
      }),
    });
    expect(mixedContentAndAmp.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });

    const nonNumericPageRoute = parseHtml({
      pageUrl: "https://example.com/index.php?page=about",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/index.php",
        headline: "Index",
        author: { "@type": "Person", name: "Bob Index" },
      })}`,
    });
    expect(nonNumericPageRoute.author.name).toBe("Alice Real");

    const rootAuthorQueryWithNumericPage = parseHtml({
      pageUrl: "https://example.com/?author=42&page=2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", url: "https://example.com/?author=42", name: "Alice Real" },
          { "@type": "Person", url: "https://example.com/", name: "Bob Home" },
        ],
      }),
    });
    expect(rootAuthorQueryWithNumericPage.author.name).toBe("Alice Real");

    for (const rootViewPageUrl of ["https://alice.example/?page=2", "https://alice.example/page/2?sort=recent"]) {
      const rootViewReconciled = parseHtml({
        pageUrl: rootViewPageUrl,
        html: `${ld({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": "https://alice.example/",
          name: "Alice Doe",
          email: "alice@example.org",
        })}${nextPayload({ author: { name: "Alice Doe", url: "https://alice.example/", bio: "Writer" } })}`,
      });
      expect(rootViewReconciled.author).toMatchObject({
        name: "Alice Doe",
        email: "alice@example.org",
        bio: "Writer",
      });
      expect(rootViewReconciled.review).toEqual([]);
    }

    // View and numeric pagination query params normalize symmetrically across page scope and candidate profile URLs
    for (const nonProfileUrl of [
      "https://news.example/?page=2",
      "https://news.example/?amp=1",
      "https://news.example/page/2?sort=recent",
      "https://news.example/story-1?amp=1",
    ]) {
      const symmetricFallback = parseHtml({
        pageUrl: "https://news.example/story-1",
        html: `<article><a rel="author" href="https://news.example/authors/alice">Alice</a></article>${ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://news.example/story-1",
          headline: "Story",
          author: {
            "@type": "Person",
            "@id": "https://news.example/authors/alice",
            name: "Alice",
            url: nonProfileUrl,
            email: "alice@news.example",
          },
        })}`,
      });
      expect(symmetricFallback.author).toMatchObject({
        name: "Alice",
        slug: "alice",
        email: "alice@news.example",
      });
      expect(symmetricFallback.review).toEqual([]);
    }

    const symmetricAmpArticle = parseHtml({
      pageUrl: "https://news.example/story-1",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://news.example/story-1?amp=1",
        headline: "Story",
        author: { "@type": "Person", name: "Alice Real", email: "alice@news.example" },
      })}`,
    });
    expect(symmetricAmpArticle.author).toMatchObject({ name: "Alice Real", email: "alice@news.example" });
    expect(symmetricAmpArticle.review).toEqual([]);

    const mixedAmpAndPage = parseHtml({
      pageUrl: "https://news.example/article.php?id=2&amp=1&page=2",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://news.example/article.php?id=2&amp=1",
        headline: "Story",
        author: { "@type": "Person", name: "Alice Real", email: "alice@news.example" },
      }),
    });
    expect(mixedAmpAndPage.author).toMatchObject({ name: "Alice Real", email: "alice@news.example" });
    expect(mixedAmpAndPage.review).toEqual([]);

    // Non-root listed article authors and multi-author homepage @graph listings never promote via pageBound
    const homepageInlineListing = parseHtml({
      pageUrl: "https://news.example/?page=2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://news.example/story-1",
            headline: "S1",
            author: { "@type": "Person", name: "Alice", url: "https://news.example/" },
          },
          {
            "@type": "NewsArticle",
            url: "https://news.example/story-2",
            headline: "S2",
            author: { "@type": "Person", name: "Bob", url: "https://news.example/authors/bob" },
          },
        ],
      }),
    });
    expect(homepageInlineListing.author.name).toBe("Unknown Author");

    const homepageGraphListing = parseHtml({
      pageUrl: "https://news.example/?page=2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://news.example/story-1", headline: "S1", author: { "@id": "#alice" } },
          { "@type": "NewsArticle", url: "https://news.example/story-2", headline: "S2", author: { "@id": "#bob" } },
          { "@type": "Person", "@id": "#alice", name: "Alice", url: "https://news.example/" },
          { "@type": "Person", "@id": "#bob", name: "Bob", url: "https://news.example/authors/bob" },
        ],
      }),
    });
    expect(homepageGraphListing.author.name).toBe("Unknown Author");

    // reviewedBy with url=pageUrl never overrides article or WebPage DOM bylines
    const reviewedByUrlOverride = parseHtml({
      pageUrl: "https://news.example/story-1",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://news.example/story-1",
        headline: "S1",
        reviewedBy: { "@type": "Person", name: "Dr. Bob Reviewer", url: "https://news.example/story-1" },
      })}`,
    });
    expect(reviewedByUrlOverride.author.name).toBe("Alice Real");

    const webPageReviewedByGraph = parseHtml({
      pageUrl: "https://news.example/about",
      html: `<article><span class="byline">By Alice Real</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", url: "https://news.example/about", reviewedBy: { "@id": "#rev" } },
          { "@type": "Person", "@id": "#rev", name: "Dr. Bob Reviewer", url: "https://news.example/about" },
        ],
      })}`,
    });
    expect(webPageReviewedByGraph.author.name).toBe("Alice Real");

    // rootProfile enforces collective directory and !hasCurrentArticle guards
    for (const collectivePayload of [
      { "@context": "https://schema.org", "@type": "Person", name: "Alice Editor", url: "https://example.com/authors" },
      { "@context": "https://schema.org", "@type": "Person", name: "Alice Editor" },
    ]) {
      const collectivePage = parseHtml({
        pageUrl: "https://example.com/authors/page/2",
        html: ld(collectivePayload),
      });
      expect(collectivePage.author.name).toBe("Unknown Author");
    }

    const articleRootReviewer = parseHtml({
      pageUrl: "https://example.com/articles/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/articles/story-1",
            headline: "Health",
            reviewedBy: { "@id": "https://example.com/#reviewer" },
          },
          { "@type": "Person", "@id": "https://example.com/#reviewer", name: "Dr. Bob Reviewer" },
        ],
      }),
    });
    expect(articleRootReviewer.author.name).toBe("Unknown Author");

    const articleRootIdPerson = parseHtml({
      pageUrl: "https://example.com/articles/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://example.com/articles/story-1", headline: "Health" },
          { "@type": "Person", "@id": "https://example.com/articles/story-1", name: "Bob Site" },
        ],
      }),
    });
    expect(articleRootIdPerson.author.name).toBe("Unknown Author");

    // Query-routed profiles under collective directory segments (/authors?id=42) are accepted as individual profiles
    const queryRoutedCollectiveSegment = parseHtml({
      pageUrl: "https://example.com/authors?id=42",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Person",
            url: "https://example.com/authors?id=42",
            name: "Alice Real",
            email: "alice@example.org",
          },
          { "@type": "Person", url: "https://example.com/authors", name: "Bob Directory" },
        ],
      }),
    });
    expect(queryRoutedCollectiveSegment.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });

    const queryPaginatedCollectiveSegment = parseHtml({
      pageUrl: "https://example.com/authors?page=2",
      html: ld({
        "@context": "https://schema.org",
        "@type": "Person",
        url: "https://example.com/authors?page=2",
        name: "Bob Directory",
      }),
    });
    expect(queryPaginatedCollectiveSegment.author.name).toBe("Unknown Author");

    // Split @id profile where a nested fragment supplies corroborating page-matching url resolves cleanly
    const splitNestedUrlCorroboration = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "https://example.com/authors/alice", name: "Alice Real" },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Story 1",
            author: {
              "@type": "Person",
              "@id": "https://example.com/authors/alice",
              url: "https://example.com/authors/alice",
              email: "alice@example.org",
            },
          },
        ],
      }),
    });
    expect(splitNestedUrlCorroboration.author).toMatchObject({
      name: "Alice Real",
      slug: "alice",
      email: "alice@example.org",
    });
    expect(splitNestedUrlCorroboration.review).toEqual([]);

    // AboutPage / WebPage inline mainEntity person with page-matching url resolves cleanly
    const aboutPageInlineMainEntity = parseHtml({
      pageUrl: "https://example.com/about",
      html: ld({
        "@context": "https://schema.org",
        "@type": "AboutPage",
        url: "https://example.com/about",
        mainEntity: {
          "@type": "Person",
          name: "Alice Real",
          url: "https://example.com/about",
          email: "alice@example.org",
        },
      }),
    });
    expect(aboutPageInlineMainEntity.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });
    expect(aboutPageInlineMainEntity.review).toEqual([]);

    // Non-homepage listing pages and non-current related articles never promote listed authors or override DOM bylines
    const sectionMultiAuthorListing = parseHtml({
      pageUrl: "https://news.example/category/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://news.example/story-1", headline: "S1", author: { "@id": "#alice" } },
          { "@type": "NewsArticle", url: "https://news.example/story-2", headline: "S2", author: { "@id": "#bob" } },
          { "@type": "Person", "@id": "#alice", name: "Alice", url: "https://news.example/category/tech" },
          { "@type": "Person", "@id": "#bob", name: "Bob", url: "https://news.example/authors/bob" },
        ],
      }),
    });
    expect(sectionMultiAuthorListing.author.name).toBe("Unknown Author");

    const relatedArticleDomByline = parseHtml({
      pageUrl: "https://news.example/articles/story-2",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://news.example/articles/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Related", url: "https://news.example/articles/story-2" },
        ],
      })}`,
    });
    expect(relatedArticleDomByline.author.name).toBe("Real Author");

    const relatedArticleNoUrl = parseHtml({
      pageUrl: "https://news.example/articles/story-2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://news.example/articles/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Related" },
        ],
      }),
    });
    expect(relatedArticleNoUrl.author.name).toBe("Unknown Author");

    // Query-routed collective-segment profile URLs do not fabricate slug "authors" or conflict with hydration slug
    const queryCollectiveWithHydrationSlug = parseHtml({
      pageUrl: "https://example.com/authors?id=42",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "Person",
        url: "https://example.com/authors?id=42",
        name: "Alice Real",
        email: "alice@example.org",
      })}${nextPayload({
        author: { id: 42, name: "Alice Real", slug: "alice-real", url: "https://example.com/authors?id=42" },
      })}`,
    });
    expect(queryCollectiveWithHydrationSlug.author).toMatchObject({
      name: "Alice Real",
      id: 42,
      slug: "alice-real",
      email: "alice@example.org",
    });
    expect(queryCollectiveWithHydrationSlug.review).toEqual([]);

    // Nested and split non-current WebPage nodes never bypass isNonCurrentArticleAuthor or override DOM bylines
    const nestedNonCurrentWebPage = parseHtml({
      pageUrl: "https://news.example/articles/story-2",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://news.example/articles/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
            mainEntityOfPage: { "@type": "WebPage", "@id": "#related-page", mainEntity: { "@id": "#alice" } },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Related", url: "https://news.example/articles/story-2" },
        ],
      })}`,
    });
    expect(nestedNonCurrentWebPage.author.name).toBe("Real Author");

    const splitNonCurrentWebPage = parseHtml({
      pageUrl: "https://news.example/about",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", "@id": "_:other-page", url: "https://news.example/other-page" },
          { "@type": "WebPage", "@id": "_:other-page", mainEntity: { "@id": "#alice" } },
          {
            "@type": "NewsArticle",
            url: "https://news.example/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Other", url: "https://news.example/about" },
        ],
      })}`,
    });
    expect(splitNonCurrentWebPage.author.name).toBe("Real Author");

    // WebPage/AboutPage mainEntity on /authors/<slug> resolves at profile scope despite co-authors or <meta name="author">
    const authorUrlWebPageCoauthor = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", url: "https://example.com/authors/alice", mainEntity: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Real",
            url: "https://example.com/authors/alice",
            email: "alice@example.org",
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Story 1",
            author: [{ "@id": "#alice" }, { "@id": "#bob" }],
          },
          { "@type": "Person", "@id": "#bob", name: "Bob Coauthor", url: "https://example.com/authors/bob" },
        ],
      }),
    });
    expect(authorUrlWebPageCoauthor.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });

    const authorUrlAboutPageBeatsMeta = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: `<meta name="author" content="Wrong Site Author">${ld({
        "@context": "https://schema.org",
        "@type": "AboutPage",
        url: "https://example.com/authors/alice",
        mainEntity: {
          "@type": "Person",
          name: "Alice Real",
          url: "https://example.com/authors/alice",
          email: "alice@example.org",
        },
      })}`,
    });
    expect(authorUrlAboutPageBeatsMeta.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });

    // AboutPage at /about does not fabricate slug "about" and reconciles cleanly with hydration slug
    const aboutPageWithHydrationSlug = parseHtml({
      pageUrl: "https://example.com/about",
      html: `${ld({
        "@context": "https://schema.org",
        "@type": "AboutPage",
        url: "https://example.com/about",
        mainEntity: {
          "@type": "Person",
          name: "Alice Real",
          url: "https://example.com/about",
          email: "alice@example.org",
        },
      })}${nextPayload({
        author: { id: 42, name: "Alice Real", slug: "alice-real", url: "https://example.com/about" },
      })}`,
    });
    expect(aboutPageWithHydrationSlug.author).toMatchObject({
      name: "Alice Real",
      id: 42,
      slug: "alice-real",
      email: "alice@example.org",
    });
    expect(aboutPageWithHydrationSlug.review).toEqual([]);

    // AboutPage mainEntity who also authored a listed liveBlogUpdate still resolves cleanly
    const aboutPageWithLiveBlogUpdate = parseHtml({
      pageUrl: "https://example.com/about",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "AboutPage", url: "https://example.com/about", mainEntity: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Real",
            url: "https://example.com/about",
            email: "alice@example.org",
          },
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live Event",
            liveBlogUpdate: [{ "@type": "BlogPosting", headline: "Update 1", author: { "@id": "#alice" } }],
          },
        ],
      }),
    });
    expect(aboutPageWithLiveBlogUpdate.author).toMatchObject({ name: "Alice Real", email: "alice@example.org" });

    // Publisher-matching Person on /authors/<slug> is never promoted via pageBound/rootProfile
    const publisherProfileGraph = ld({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "NewsArticle",
          url: "https://example.com/authors/alice",
          headline: "Alice Archive",
          author: { "@id": "#pub" },
          publisher: { "@type": "Organization", name: "Daily Bugle" },
        },
        { "@type": "Person", "@id": "#pub", name: "Daily Bugle", url: "https://example.com/authors/alice" },
      ],
    });
    expect(
      parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: `<div class="author-header"><h1>Alice Real</h1></div>${publisherProfileGraph}`,
      }).author.name,
    ).toBe("Alice Real");
    expect(
      parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: `<meta name="author" content="Alice Real">${publisherProfileGraph}`,
      }).author.name,
    ).toBe("Alice Real");
    expect(
      parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: publisherProfileGraph,
      }).author.name,
    ).toBe("Unknown Author");

    // Listed liveBlogUpdate authors never override DOM bylines or promote on non-profile pages
    const liveBlogUpdateByline = parseHtml({
      pageUrl: "https://news.example/articles/story-2",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://news.example/articles/live-1",
            headline: "Related Live Blog",
            liveBlogUpdate: [{ "@type": "BlogPosting", headline: "Update 1", author: { "@id": "#updater" } }],
          },
          { "@type": "Person", "@id": "#updater", name: "Alice Updater", url: "https://news.example/articles/story-2" },
        ],
      })}`,
    });
    expect(liveBlogUpdateByline.author.name).toBe("Real Author");

    const liveBlogUpdateSection = parseHtml({
      pageUrl: "https://news.example/category/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://news.example/live-1",
            headline: "Live 1",
            liveBlogUpdate: [
              { "@type": "BlogPosting", headline: "U1", author: { "@id": "#alice" } },
              { "@type": "BlogPosting", headline: "U2", author: { "@id": "#bob" } },
            ],
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
          { "@type": "Person", "@id": "#bob", name: "Bob Updater", url: "https://news.example/authors/bob" },
        ],
      }),
    });
    expect(liveBlogUpdateSection.author.name).toBe("Unknown Author");

    // Split WebPage with @type-only CollectionPage fragment or conflicting nested WebPage url never promotes mainEntity
    const splitCollectionPageTypeOnly = parseHtml({
      pageUrl: "https://news.example/about",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", "@id": "#page", url: "https://news.example/about", mainEntity: { "@id": "#alice" } },
          { "@type": "CollectionPage", "@id": "#page" },
          {
            "@type": "NewsArticle",
            url: "https://news.example/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Listed", url: "https://news.example/about" },
        ],
      })}`,
    });
    expect(splitCollectionPageTypeOnly.author.name).toBe("Real Author");

    const conflictingNestedWebPageUrl = parseHtml({
      pageUrl: "https://news.example/about",
      html: `<article><span class="byline">By Real Author</span></article>${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": "#page",
            url: "https://news.example/other-page",
            mainEntity: { "@id": "#alice" },
          },
          {
            "@type": "NewsArticle",
            url: "https://news.example/story-1",
            headline: "Related",
            author: { "@id": "#alice" },
            mainEntityOfPage: { "@type": "WebPage", "@id": "#page", url: "https://news.example/about" },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Listed", url: "https://news.example/about" },
        ],
      })}`,
    });
    expect(conflictingNestedWebPageUrl.author.name).toBe("Real Author");

    // Editor profile page at /authors/<slug> resolves standalone root Person despite listed-article editor credit
    const editorProfileWithListedArticle = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Editor",
            url: "https://example.com/authors/alice",
            email: "alice@example.org",
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            editor: { "@id": "#alice" },
            author: { "@id": "#bob" },
          },
          { "@type": "Person", "@id": "#bob", name: "Bob Writer", url: "https://example.com/authors/bob" },
        ],
      }),
    });
    expect(editorProfileWithListedArticle.author).toMatchObject({ name: "Alice Editor", email: "alice@example.org" });

    // Split WebPage + @type-only ProfilePage resolves mainEntity across split fragments
    const splitWebPageProfilePage = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": "#page",
            url: "https://example.com/authors/alice",
            mainEntity: { "@type": "Person", name: "Alice Writer", url: "https://example.com/authors/alice" },
          },
          { "@type": "ProfilePage", "@id": "#page" },
        ],
      }),
    });
    expect(splitWebPageProfilePage.author.name).toBe("Alice Writer");
    expect(splitWebPageProfilePage.authors).toHaveLength(1);

    // URL-less reviewedBy on a listed article is not promoted on /authors/<slug>
    const listedArticleUrlLessReviewer = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://example.com/story-1", headline: "S1", reviewedBy: { "@id": "#rev" } },
          { "@type": "Person", "@id": "#rev", name: "Dr. Bob Reviewer" },
        ],
      }),
    });
    expect(listedArticleUrlLessReviewer.author.name).toBe("Unknown Author");

    // Split Person, split Organization, and @type: "Author" publisher matches are rejected on /authors/<slug>
    for (const graph of [
      [
        {
          "@type": "NewsArticle",
          url: "https://example.com/story-1",
          headline: "S1",
          publisher: { "@type": "Organization", name: "Daily News" },
          author: { "@id": "#p" },
        },
        { "@type": "Person", "@id": "#p", url: "https://example.com/authors/daily-news" },
        { "@id": "#p", name: "Daily News" },
      ],
      [
        {
          "@type": "NewsArticle",
          url: "https://example.com/story-1",
          headline: "S1",
          publisher: { "@id": "#pub" },
          author: { "@id": "#p" },
        },
        { "@type": "NewsMediaOrganization", "@id": "#pub", url: "https://example.com" },
        { "@id": "#pub", name: "Daily News" },
        { "@type": "Person", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
      ],
      [
        {
          "@type": "NewsArticle",
          url: "https://example.com/story-1",
          headline: "S1",
          publisher: { "@type": "Organization", name: "Daily News" },
          author: { "@id": "#p" },
        },
        { "@type": "Author", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/daily-news",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
      expect(res.issues.some(({ message }) => message.includes("matches publisher"))).toBe(true);
    }

    // Split and untyped liveBlogUpdate items still mark their authors as subordinate
    for (const graph of [
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://news.example/live-1",
          headline: "Live 1",
          liveBlogUpdate: [{ "@id": "#u1" }],
        },
        { "@type": "BlogPosting", "@id": "#u1", headline: "U1" },
        { "@id": "#u1", author: { "@id": "#alice" } },
        { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
      ],
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://news.example/live-1",
          headline: "Live 1",
          liveBlogUpdate: [{ headline: "U1", author: { "@id": "#alice" } }],
        },
        { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://news.example/category/tech",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Split LiveBlogPosting with liveBlogUpdate on an untyped @id fragment keeps updates subordinate
    const splitLiveBlogMain = parseHtml({
      pageUrl: "https://news.example/live-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            "@id": "#live",
            url: "https://news.example/live-1",
            headline: "Live 1",
            author: { "@type": "Person", name: "Main Anchor", url: "https://news.example/authors/main-anchor" },
          },
          { "@id": "#live", liveBlogUpdate: [{ "@id": "#u1" }] },
          {
            "@type": "BlogPosting",
            "@id": "#u1",
            url: "https://news.example/live-1#update-1",
            headline: "U1",
            author: { "@type": "Person", name: "Alice Updater", url: "https://news.example/authors/alice" },
          },
        ],
      }),
    });
    expect(splitLiveBlogMain.author.name).toBe("Main Anchor");

    const splitLiveBlogSection = parseHtml({
      pageUrl: "https://news.example/category/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "LiveBlogPosting", "@id": "#live", url: "https://news.example/live-1", headline: "Live 1" },
          { "@id": "#live", liveBlogUpdate: [{ "@id": "#u1" }] },
          { "@id": "#u1", headline: "U1", author: { "@id": "#alice" } },
          { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
        ],
      }),
    });
    expect(splitLiveBlogSection.author.name).toBe("Unknown Author");

    // Split NewsArticle with reviewedBy/editor on untyped fragments classifies listed roles cleanly in both directions
    const splitArticleReviewer = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#story", url: "https://example.com/story-1", headline: "S1" },
          { "@id": "#story", reviewedBy: { "@id": "#rev" } },
          { "@type": "Person", "@id": "#rev", name: "Dr. Bob Reviewer" },
        ],
      }),
    });
    expect(splitArticleReviewer.author.name).toBe("Unknown Author");

    const splitArticleEditorProfile = parseHtml({
      pageUrl: "https://example.com/authors/bob",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#story", url: "https://example.com/story-1" },
          { "@id": "#story", headline: "S1", editor: { "@id": "#bob" } },
          { "@type": "Person", "@id": "#bob", name: "Bob Editor", url: "https://example.com/authors/bob" },
        ],
      }),
    });
    expect(splitArticleEditorProfile.author.name).toBe("Bob Editor");

    // Publisher-matching guard handles split articles, normalized/synthesized names, and deduplicates issues across articles
    const splitArticlePubMatch = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            "@id": "#a1",
            url: "https://example.com/s1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Daily News" },
          },
          { "@id": "#a1", author: { "@id": "#p" } },
          { "@type": "Person", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
        ],
      }),
    });
    expect(splitArticlePubMatch.author.name).toBe("Unknown Author");
    expect(splitArticlePubMatch.issues).toHaveLength(1);

    for (const [pubName, person] of [
      [
        "Daily News",
        { "@type": "Person", "@id": "#p", name: "By Daily News", url: "https://example.com/authors/daily-news" },
      ],
      [
        "Daily News",
        { "@type": "Person", "@id": "#p", name: "<b>Daily News</b>", url: "https://example.com/authors/daily-news" },
      ],
      [
        "Daily News",
        {
          "@type": "Person",
          "@id": "#p",
          givenName: "Daily",
          familyName: "News",
          url: "https://example.com/authors/daily-news",
        },
      ],
      [
        "Daily &amp; News",
        { "@type": "Person", "@id": "#p", name: "Daily & News", url: "https://example.com/authors/daily-news" },
      ],
    ] as const) {
      const normalizedPubMatch = parseHtml({
        pageUrl: "https://example.com/authors/daily-news",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/s1",
              headline: "S1",
              publisher: { "@type": "Organization", name: pubName },
              author: { "@id": "#p" },
            },
            person,
          ],
        }),
      });
      expect(normalizedPubMatch.author.name).toBe("Unknown Author");
      expect(normalizedPubMatch.issues).toHaveLength(1);
    }

    const dedupPubIssues = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/s1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/s2",
            headline: "S2",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/s3",
            headline: "S3",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          { "@type": "Person", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
        ],
      }),
    });
    expect(dedupPubIssues.author.name).toBe("Unknown Author");
    expect(dedupPubIssues.issues).toHaveLength(1);

    // Subordinate ProfilePage inside liveBlogUpdate does not set hasProfilePage or suppress current NewsArticle
    const subordinateProfilePage = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live",
            liveBlogUpdate: [
              {
                "@type": "BlogPosting",
                headline: "U1",
                mainEntityOfPage: { "@type": "ProfilePage", mainEntity: { "@type": "Person", name: "Bob Live" } },
              },
            ],
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/alice",
            headline: "Bio",
            author: { "@type": "Person", name: "Alice Real", url: "https://example.com/authors/alice" },
          },
        ],
      }),
    });
    expect(subordinateProfilePage.author.name).toBe("Alice Real");

    // Current split NewsArticle resolves author, co-authors, article, dates, and publisher across untyped @id fragments
    const splitAuthorProfileArticle = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#bio", headline: "About Alice" },
          { "@id": "#bio", url: "https://example.com/authors/alice", author: { "@id": "#alice" } },
          { "@type": "Person", "@id": "#alice", name: "Alice Real", url: "https://example.com/authors/alice" },
        ],
      }),
    });
    expect(splitAuthorProfileArticle.author.name).toBe("Alice Real");

    const splitCurrentAuthor = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#story", url: "https://example.com/story-1", headline: "Breaking" },
          {
            "@id": "#story",
            author: { "@type": "Person", name: "Jane Reporter", url: "https://example.com/authors/jane" },
          },
        ],
      }),
    });
    expect(splitCurrentAuthor.author.name).toBe("Jane Reporter");

    const splitCurrentCoauthors = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            "@id": "#story",
            url: "https://example.com/story-1",
            headline: "Breaking",
            author: { "@type": "Person", name: "Alice One", url: "https://example.com/authors/alice" },
          },
          { "@id": "#story", author: { "@type": "Person", name: "Bob Two", url: "https://example.com/authors/bob" } },
        ],
      }),
    });
    expect(splitCurrentCoauthors.authors.map(({ name }) => name)).toEqual(["Alice One", "Bob Two"]);

    const splitCurrentArticleMetadata = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            "@id": "#story",
            headline: "Breaking",
            author: { "@type": "Person", name: "Jane Reporter" },
          },
          {
            "@id": "#story",
            url: "https://example.com/story-1",
            datePublished: "2026-01-02T10:00:00Z",
            publisher: { "@type": "Organization", name: "Daily News" },
          },
        ],
      }),
    });
    expect(splitCurrentArticleMetadata.articles).toHaveLength(1);
    expect(splitCurrentArticleMetadata.metadata.publishedTime).toBe("2026-01-02T10:00:00.000Z");
    expect(splitCurrentArticleMetadata.editorial.publisher).toBe("Daily News");

    const splitRootArticleNoUrl = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#s", headline: "Breaking" },
          { "@type": "NewsArticle", "@id": "#s", author: { "@type": "Person", name: "Jane Reporter" } },
        ],
      }),
    });
    expect(splitRootArticleNoUrl.author.name).toBe("Jane Reporter");

    // Split subordinate ProfilePage and non-substantive ProfilePage stubs inside liveBlogUpdate never hijack or block authors
    const splitSubordinateProfilePage = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live",
            liveBlogUpdate: [
              { "@type": "BlogPosting", headline: "U1", mainEntityOfPage: { "@type": "ProfilePage", "@id": "#pp" } },
            ],
          },
          { "@id": "#pp", mainEntity: { "@type": "Person", name: "Bob Live" } },
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/alice",
            headline: "Bio",
            author: { "@type": "Person", name: "Alice Real", url: "https://example.com/authors/alice" },
          },
        ],
      }),
    });
    expect(splitSubordinateProfilePage.author.name).toBe("Alice Real");

    const nonSubstantiveSubordinateProfilePage = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live",
            liveBlogUpdate: [{ "@id": "#u1" }],
          },
          { "@type": "ProfilePage", "@id": "#u1" },
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/alice",
            headline: "Bio",
            author: { "@type": "Person", name: "Alice Real", url: "https://example.com/authors/alice" },
          },
        ],
      }),
    });
    expect(nonSubstantiveSubordinateProfilePage.author.name).toBe("Alice Real");

    // Untyped and non-article subordinate liveBlogUpdate editor credits do not block /authors/<slug> profile pages
    for (const graph of [
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://example.com/live-1",
          headline: "Live",
          liveBlogUpdate: [{ "@id": "#u1" }],
        },
        { "@id": "#u1", headline: "U1", editor: { "@id": "#bob" } },
        { "@type": "Person", "@id": "#bob", name: "Bob Editor", url: "https://example.com/authors/bob" },
      ],
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://example.com/live-1",
          headline: "Live",
          liveBlogUpdate: [{ "@type": "CreativeWork", headline: "U1", editor: { "@id": "#bob" } }],
        },
        { "@type": "Person", "@id": "#bob", name: "Bob Editor", url: "https://example.com/authors/bob" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/bob",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Bob Editor");
    }

    // String/untyped publisher-matching authors and multi-article publisher-matching authors stay consistently rejected
    for (const author of ["Daily News", { name: "Daily News" }]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/daily-news",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/authors/daily-news",
              headline: "Bio",
              publisher: { "@type": "Organization", name: "Daily News" },
              author,
            },
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
      expect(res.issues).toHaveLength(1);
    }

    const multiArticlePubMatch = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/daily-news",
            headline: "Profile",
            author: { "@id": "#p" },
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          { "@type": "Person", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
        ],
      }),
    });
    expect(multiArticlePubMatch.author.name).toBe("Unknown Author");
    expect(multiArticlePubMatch.issues).toHaveLength(1);

    // Subordinate liveBlogUpdate article reference does not poison emittedArticleIds for the real current article
    const subordinateCitationRef = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live",
            liveBlogUpdate: [
              { "@type": "BlogPosting", headline: "U1", citation: { "@type": "NewsArticle", "@id": "#story" } },
            ],
          },
          {
            "@type": "NewsArticle",
            "@id": "#story",
            url: "https://example.com/story-1",
            headline: "Real Story",
            datePublished: "2026-01-02T10:00:00Z",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: "Jane Reporter",
          },
        ],
      }),
    });
    expect(subordinateCitationRef.author.name).toBe("Jane Reporter");
    expect(subordinateCitationRef.articles).toHaveLength(1);
    expect(subordinateCitationRef.metadata.publishedTime).toBe("2026-01-02T10:00:00.000Z");
    expect(subordinateCitationRef.editorial.publisher).toBe("Daily News");

    // rootArticleKeys includes untyped root fragments of split articles (preventing both false positives and false negatives)
    const splitRootArticleFp = parseHtml({
      pageUrl: "https://example.com/section/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#a1", url: "https://example.com/other-story", headline: "Other" },
          { "@id": "#a2", headline: "Listed Story" },
          {
            "@type": "ItemList",
            itemListElement: [
              { "@type": "NewsArticle", "@id": "#a2", author: { "@type": "Person", name: "Bob Listed" } },
            ],
          },
        ],
      }),
    });
    expect(splitRootArticleFp.author.name).toBe("Unknown Author");

    const splitRootArticleFn = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@id": "#a1", headline: "Main Story", author: { "@type": "Person", name: "Jane Reporter" } },
          { "@type": "WebPage", mainEntity: { "@type": "NewsArticle", "@id": "#a1" } },
        ],
      }),
    });
    expect(splitRootArticleFn.author.name).toBe("Jane Reporter");

    // ProfilePage.mainEntity stays consistent with publisher-matching rejection on /authors/<slug>
    const profilePagePublisherMatch = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ProfilePage", mainEntity: { "@id": "#p" } },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          { "@type": "Person", "@id": "#p", name: "Daily News", url: "https://example.com/authors/daily-news" },
        ],
      }),
    });
    expect(profilePagePublisherMatch.author.name).toBe("Unknown Author");
    expect(profilePagePublisherMatch.issues).toHaveLength(1);

    // Full name takes precedence over familyName so surnames matching publisher are not falsely rejected
    const surnameMatchesPublisher = parseHtml({
      pageUrl: "https://example.com/authors/steve-forbes",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Forbes" },
            author: { "@id": "#steve" },
          },
          {
            "@type": "Person",
            "@id": "#steve",
            name: "Steve Forbes",
            familyName: "Forbes",
            url: "https://example.com/authors/steve-forbes",
          },
        ],
      }),
    });
    expect(surnameMatchesPublisher.author.name).toBe("Steve Forbes");
    expect(surnameMatchesPublisher.issues).toEqual([]);

    // Descendants of @id-referenced liveBlogUpdate items stay subordinate and cannot escape guards
    const liveBlogUpdateDescendant = parseHtml({
      pageUrl: "https://news.example/category/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "LiveBlogPosting",
            url: "https://news.example/live-1",
            headline: "Live 1",
            liveBlogUpdate: [{ "@id": "#u1" }],
          },
          {
            "@type": "BlogPosting",
            "@id": "#u1",
            headline: "U1",
            hasPart: { "@type": "BlogPosting", headline: "Part", author: { "@id": "#alice" } },
          },
          { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
        ],
      }),
    });
    expect(liveBlogUpdateDescendant.author.name).toBe("Unknown Author");

    // Split Organization publisher still extracts editorial.publisher
    const splitOrgPublisher = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Real Story",
            author: "Jane Reporter",
            publisher: { "@id": "#pub" },
          },
          { "@type": "Organization", "@id": "#pub" },
          { "@id": "#pub", name: "Daily News" },
        ],
      }),
    });
    expect(splitOrgPublisher.editorial.publisher).toBe("Daily News");

    // Split givenName + familyName synthesizes full name without matching isolated surname to publisher; familyName-only reports .familyName
    const splitGivenFamilyNoFalsePubMatch = parseHtml({
      pageUrl: "https://example.com/authors/steve-forbes",
      html: `<meta name="author" content="Steve Forbes">${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Forbes" },
            author: { "@id": "#steve" },
          },
          { "@type": "Person", "@id": "#steve", givenName: "Steve", url: "https://example.com/authors/steve-forbes" },
          { "@id": "#steve", familyName: "Forbes" },
        ],
      })}`,
    });
    expect(splitGivenFamilyNoFalsePubMatch.issues).toEqual([]);

    const familyOnlyPubMatch = parseHtml({
      pageUrl: "https://example.com/authors/forbes",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Forbes" },
            author: { "@id": "#f" },
          },
          { "@type": "Person", "@id": "#f", familyName: "Forbes", url: "https://example.com/authors/forbes" },
        ],
      }),
    });
    expect(familyOnlyPubMatch.author.name).toBe("Unknown Author");
    expect(familyOnlyPubMatch.issues[0]?.sourcePath).toBe("script[0].@graph[1].familyName");

    // Untyped intermediate objects inside @id-referenced or inline liveBlogUpdate still mark their authors subordinate
    for (const graph of [
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://news.example/live-1",
          headline: "Live 1",
          liveBlogUpdate: [{ "@id": "#u1" }],
        },
        { "@type": "BlogPosting", "@id": "#u1", headline: "U1", hasPart: { author: { "@id": "#alice" } } },
        { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
      ],
      [
        {
          "@type": "LiveBlogPosting",
          url: "https://news.example/live-1",
          headline: "Live 1",
          liveBlogUpdate: [{ headline: "U1", hasPart: { author: "#alice" } }],
        },
        { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://news.example/category/tech",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // WebPage.mainEntity targeting a Person defined inline inside liveBlogUpdate still resolves
    const webPageMainEntityInLiveBlog = parseHtml({
      pageUrl: "https://example.com/about-alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", url: "https://example.com/about-alice", mainEntity: { "@id": "#alice" } },
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live 1",
            liveBlogUpdate: [
              {
                "@type": "BlogPosting",
                headline: "U1",
                author: {
                  "@type": "Person",
                  "@id": "#alice",
                  name: "Alice Reporter",
                  url: "https://example.com/about-alice",
                },
              },
            ],
          },
        ],
      }),
    });
    expect(webPageMainEntityInLiveBlog.author.name).toBe("Alice Reporter");

    // Split Organization referenced as NewsArticle.author is rejected by isRelatedPerson
    const splitOrgAsAuthor = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", url: "https://example.com/story-1", headline: "Story", author: { "@id": "#org" } },
          { "@type": "Organization", "@id": "#org" },
          { "@id": "#org", name: "Acme News Corp" },
        ],
      }),
    });
    expect(splitOrgAsAuthor.author.name).toBe("Unknown Author");

    // Same-fragment givenName+familyName pair is retained for publisher-match quarantine even when an earlier fragment has a short givenName
    const splitPairRetainedPubMatch = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/daily-news",
            headline: "S1",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          { "@type": "Person", "@id": "#p", givenName: "A" },
          { "@id": "#p", givenName: "Daily", familyName: "News" },
        ],
      }),
    });
    expect(splitPairRetainedPubMatch.author.name).toBe("Unknown Author");
    expect(splitPairRetainedPubMatch.issues[0]?.sourcePath).toBe("script[0].@graph[2].givenName");

    // Author profile root fragment + split name defined inside liveBlogUpdate resolves cleanly
    const authorProfileNameInLiveBlog = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", url: "https://example.com/authors/alice" },
          {
            "@type": "LiveBlogPosting",
            url: "https://example.com/live-1",
            headline: "Live 1",
            liveBlogUpdate: [
              {
                "@type": "BlogPosting",
                headline: "U1",
                author: { "@type": "Person", "@id": "#alice", name: "Alice Reporter" },
              },
            ],
          },
        ],
      }),
    });
    expect(authorProfileNameInLiveBlog.author.name).toBe("Alice Reporter");
    expect(authorProfileNameInLiveBlog.review).toEqual([]);

    // Untyped liveBlogUpdate containers without @type or @id still mark linked updates subordinate
    const untypedLiveBlogContainer = parseHtml({
      pageUrl: "https://news.example/category/tech",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            url: "https://news.example/live-1",
            mainEntity: { liveBlogUpdate: [{ "@id": "#u1" }] },
          },
          { "@type": "BlogPosting", "@id": "#u1", headline: "U1", author: { "@id": "#alice" } },
          { "@type": "Person", "@id": "#alice", name: "Alice Updater", url: "https://news.example/category/tech" },
        ],
      }),
    });
    expect(untypedLiveBlogContainer.author.name).toBe("Unknown Author");

    // familyName-only Person records author.name provenance at .familyName
    const familyNameOnlyProvenance = parseHtml({
      pageUrl: "https://example.com/authors/smith",
      html: ld({
        "@context": "https://schema.org",
        "@type": "Person",
        familyName: "Smith",
        url: "https://example.com/authors/smith",
      }),
    });
    expect(familyNameOnlyProvenance.author.name).toBe("Smith");
    expect(familyNameOnlyProvenance.provenance.find(({ field }) => field === "author.name")?.sourcePath).toBe(
      "script[0].familyName",
    );

    // Single-part synthesized names are retained when another fragment's opposing part fails personName validation
    for (const [frags, expectedPath] of [
      [
        [
          { "@type": "Person", "@id": "#p", givenName: "Daily News" },
          { "@id": "#p", familyName: "X" },
        ],
        "script[0].@graph[1].givenName",
      ],
      [
        [
          { "@type": "Person", "@id": "#p", givenName: "A" },
          { "@id": "#p", familyName: "Daily News" },
        ],
        "script[0].@graph[2].familyName",
      ],
      [
        [
          { "@type": "Person", "@id": "#p", givenName: "Daily News" },
          { "@id": "#p", familyName: "a".repeat(120) },
        ],
        "script[0].@graph[1].givenName",
      ],
    ] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/daily-news",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/authors/daily-news",
              headline: "S1",
              publisher: { "@type": "Organization", name: "Daily News" },
              author: { "@id": "#p" },
            },
            ...frags,
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
      expect(res.issues[0]?.sourcePath).toBe(expectedPath);
    }

    // Non-article editor/reviewedBy roles on split WebPage fragments or untyped containers are excluded from promotion
    const splitWebPageEditor = parseHtml({
      pageUrl: "https://example.com/story",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", "@id": "#wp", url: "https://example.com/story" },
          { "@id": "#wp", editor: { "@id": "#ed" } },
          { "@type": "Person", "@id": "#ed", name: "Ed Editor", url: "https://example.com/story" },
        ],
      }),
    });
    expect(splitWebPageEditor.author.name).toBe("Unknown Author");

    const untypedContainerReviewer = parseHtml({
      pageUrl: "https://example.com/story",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", url: "https://example.com/story", mainEntity: { reviewedBy: { "@id": "#rev" } } },
          { "@type": "Person", "@id": "#rev", name: "Rita Reviewer", url: "https://example.com/story" },
        ],
      }),
    });
    expect(untypedContainerReviewer.author.name).toBe("Unknown Author");

    // Non-Person fragments sharing @id neither cause false-positive publisher quarantine nor suppress real publisher matches
    const sharedIdProfilePageNoFalsePubMatch = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ProfilePage",
            "@id": "https://example.com/authors/alice",
            name: "Daily News",
            mainEntity: { "@id": "https://example.com/authors/alice" },
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alice",
            name: "Alice Reporter",
            url: "https://example.com/authors/alice",
          },
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Story 1",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "https://example.com/authors/alice" },
          },
        ],
      }),
    });
    expect(sharedIdProfilePageNoFalsePubMatch.author.name).toBe("Alice Reporter");
    expect(sharedIdProfilePageNoFalsePubMatch.issues).toEqual([]);

    for (const nonPersonFrag of [
      { "@type": "WebPage", "@id": "#p", name: "Author Page" },
      { "@type": "Thing", "@id": "#p", familyName: "Other" },
    ]) {
      const sharedIdNonPersonNoSuppression = parseHtml({
        pageUrl: "https://example.com/authors/daily-news",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/authors/daily-news",
              headline: "S1",
              publisher: { "@type": "Organization", name: "Daily News" },
              author: { "@id": "#p" },
            },
            { "@type": "Person", "@id": "#p", givenName: "Daily News" },
            nonPersonFrag,
          ],
        }),
      });
      expect(sharedIdNonPersonNoSuppression.author.name).toBe("Unknown Author");
      expect(sharedIdNonPersonNoSuppression.issues[0]?.sourcePath).toBe("script[0].@graph[1].givenName");
    }

    // Oversized givenName+familyName pair or identical single-part given/family does not suppress publisher-match quarantine
    for (const [pubName, frags, expectedPath] of [
      [
        "News",
        [
          { "@type": "Person", "@id": "#p", familyName: "News" },
          { "@id": "#p", givenName: "Daily", familyName: "x".repeat(116) },
        ],
        "script[0].@graph[1].familyName",
      ],
      [
        "Daily",
        [
          { "@type": "Person", "@id": "#p", givenName: "Daily" },
          { "@id": "#p", givenName: "x".repeat(116), familyName: "News" },
        ],
        "script[0].@graph[1].givenName",
      ],
      [
        "Alice",
        [
          { "@type": "Person", "@id": "#p", givenName: "Alice" },
          { "@id": "#p", familyName: "Alice" },
        ],
        "script[0].@graph[1].givenName",
      ],
    ] as const) {
      const res = parseHtml({
        pageUrl: `https://example.com/authors/${pubName.toLowerCase()}`,
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: `https://example.com/authors/${pubName.toLowerCase()}`,
              headline: "S1",
              publisher: { "@type": "Organization", name: pubName },
              author: { "@id": "#p" },
            },
            ...frags,
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
      expect(res.issues[0]?.sourcePath).toBe(expectedPath);
    }

    // External listed ItemList and non-current WebPage editors do not block the editor's own author profile, while current-page and non-profile roles stay blocked
    const itemListEditorOnProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          {
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                item: {
                  headline: "Story Alice Edited",
                  url: "https://example.com/story-1",
                  editor: { "@id": "#alice" },
                },
              },
            ],
          },
        ],
      }),
    });
    expect(itemListEditorOnProfile.author.name).toBe("Alice Editor");
    expect(itemListEditorOnProfile.articles).toHaveLength(1);

    const itemListEditorOnNonProfile = parseHtml({
      pageUrl: "https://example.com/story-2",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/story-2" },
          {
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                item: {
                  headline: "Story Alice Edited",
                  url: "https://example.com/story-1",
                  editor: { "@id": "#alice" },
                },
              },
            ],
          },
        ],
      }),
    });
    expect(itemListEditorOnNonProfile.author.name).toBe("Unknown Author");

    const nonCurrentWebPageEditorOnProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          { "@type": "WebPage", url: "https://example.com/other-story", editor: { "@id": "#alice" } },
        ],
      }),
    });
    expect(nonCurrentWebPageEditorOnProfile.author.name).toBe("Alice Editor");

    const currentWebPageEditorOnProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          { "@type": "WebPage", url: "https://example.com/authors/alice", editor: { "@id": "#alice" } },
        ],
      }),
    });
    expect(currentWebPageEditorOnProfile.author.name).toBe("Unknown Author");

    // Split WebPage typed on a nested fragment still recognizes root mainEntity on the current page
    const splitWebPageNestedType = parseHtml({
      pageUrl: "https://example.com/about-alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@id": "#page", url: "https://example.com/about-alice", mainEntity: { "@id": "#alice" } },
          {
            "@type": "Person",
            "@id": "#alice",
            name: "Alice Reporter",
            mainEntityOfPage: { "@type": "WebPage", "@id": "#page" },
          },
        ],
      }),
    });
    expect(splitWebPageNestedType.author.name).toBe("Alice Reporter");

    // Organization sharing @id with WebSite does not emit WebSite.name as editorial.publisher
    const orgSharedIdWithWebSite = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Story 1",
            publisher: { "@id": "#site" },
            author: { "@type": "Person", name: "Alice Reporter" },
          },
          { "@type": "Organization", "@id": "#site", name: "Daily News" },
          { "@type": "WebSite", "@id": "#site", name: "Daily News Homepage" },
        ],
      }),
    });
    expect(orgSharedIdWithWebSite.editorial.publisher).toBe("Daily News");
    expect(orgSharedIdWithWebSite.review).toEqual([]);

    // @id-referenced ItemList non-article works and external mainEntityOfPage role containers do not block the editor's own author profile
    const itemListRefEditorOnProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#work-1" } }] },
          { "@type": "CreativeWork", "@id": "#work-1", headline: "Story Alice Edited", editor: { "@id": "#alice" } },
        ],
      }),
    });
    expect(itemListRefEditorOnProfile.author.name).toBe("Alice Editor");

    for (const extraNodes of [
      [
        {
          "@type": "MedicalWebPage",
          headline: "Heart Health Guide",
          mainEntityOfPage: "https://example.com/guides/heart-health",
          reviewedBy: { "@id": "#alice" },
        },
      ],
      [
        {
          "@type": "MedicalWebPage",
          headline: "Heart Health Guide",
          mainEntityOfPage: { "@id": "#guide-page" },
          reviewedBy: { "@id": "#alice" },
        },
        { "@type": "WebPage", "@id": "#guide-page", url: "https://example.com/guides/heart-health" },
      ],
    ]) {
      const externalMainEntityReviewer = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
            ...extraNodes,
          ],
        }),
      });
      expect(externalMainEntityReviewer.author.name).toBe("Alice Editor");
    }

    // Current-page mainEntityOfPage and BreadcrumbList (inline or split) still block editor/reviewer promotion
    for (const extraNodes of [
      [
        {
          "@type": "MedicalWebPage",
          headline: "Alice Page",
          mainEntityOfPage: "https://example.com/authors/alice",
          reviewedBy: { "@id": "#alice" },
        },
      ],
      [
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            {
              "@type": "ListItem",
              position: 1,
              item: { "@type": "WebPage", "@id": "https://example.com/authors/alice", editor: { "@id": "#alice" } },
            },
          ],
        },
      ],
      [
        { "@type": "BreadcrumbList", "@id": "#bc" },
        {
          "@id": "#bc",
          itemListElement: [
            {
              "@type": "ListItem",
              position: 1,
              item: { "@type": "WebPage", "@id": "#wp", editor: { "@id": "#alice" } },
            },
          ],
        },
      ],
    ]) {
      const blockedCurrentPageRole = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
            ...extraNodes,
          ],
        }),
      });
      expect(blockedCurrentPageRole.author.name).toBe("Unknown Author");
    }

    // By-prefixed split givenName/familyName normalizes via personName before deduplicating for publisher-match quarantine
    const byPrefixedSplitPubMatch = parseHtml({
      pageUrl: "https://example.com/authors/daily-news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/authors/daily-news",
            headline: "Profile Story",
            publisher: { "@type": "Organization", name: "Daily News" },
            author: { "@id": "#p" },
          },
          { "@type": "Person", "@id": "#p", givenName: "By Daily News" },
          { "@type": "Person", "@id": "#p", familyName: "Daily News" },
        ],
      }),
    });
    expect(byPrefixedSplitPubMatch.author.name).toBe("Unknown Author");
    expect(byPrefixedSplitPubMatch.issues[0]?.sourcePath).toBe("script[0].@graph[1].givenName");

    // Non-ASCII author profile URLs reconcile with decoded CMS hydration slugs across JSON-LD @id and CMS identities
    const nonAsciiSlugBridge = parseHtml({
      pageUrl: "https://example.com/story-1",
      html: `${ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/story-1",
            headline: "Story 1",
            author: { "@id": "#jose" },
          },
          { "@type": "Person", "@id": "#jose", name: "José García", url: "https://example.com/authors/josé-garcía" },
        ],
      })}<script>window.qt = { data: { story: { headline: "Story 1", authors: [{ id: 42, name: "José García", slug: "josé-garcía" }] } } };</script>`,
    });
    expect(nonAsciiSlugBridge.author.name).toBe("José García");
    expect(nonAsciiSlugBridge.author.id).toBe(42);
    expect(nonAsciiSlugBridge.review).toEqual([]);

    // Fragment @id in mainEntityOfPage does not promote split or external articles to current page
    const splitExternalArticleFragmentMainEntity = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/stories/story-a",
            headline: "Main Story A",
            author: { "@type": "Person", name: "Alice Main", url: "https://example.com/authors/alice" },
          },
          {
            "@type": "NewsArticle",
            "@id": "#related-art",
            url: "https://example.com/stories/story-b",
            headline: "Related Story B",
            author: { "@type": "Person", name: "Bob Related", url: "https://example.com/authors/bob" },
          },
          { "@id": "#related-art", mainEntityOfPage: { "@id": "#related-page" } },
          { "@type": "WebPage", "@id": "#related-page", url: "https://example.com/stories/story-b" },
        ],
      }),
    });
    expect(splitExternalArticleFragmentMainEntity.author.name).toBe("Alice Main");
    expect(splitExternalArticleFragmentMainEntity.articles.map((a) => a.title)).toEqual(["Main Story A"]);

    const profileExternalArticleFragmentMainEntity = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Profile", url: "https://example.com/authors/alice" },
          {
            "@type": "NewsArticle",
            "@id": "#other-art",
            url: "https://example.com/stories/other-story",
            headline: "Other Story",
            author: { "@type": "Person", name: "Bob Writer", url: "https://example.com/authors/bob" },
          },
          { "@id": "#other-art", mainEntityOfPage: { "@id": "#other-page" } },
          { "@type": "WebPage", "@id": "#other-page", url: "https://example.com/stories/other-story" },
        ],
      }),
    });
    expect(profileExternalArticleFragmentMainEntity.author.name).toBe("Alice Profile");

    // Split BreadcrumbList with single-object itemListElement still blocks editor promotion
    const splitSingleObjBreadcrumbEditor = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          { "@type": "BreadcrumbList", "@id": "#bc" },
          { "@id": "#bc", itemListElement: { "@type": "WebPage", "@id": "#wp", editor: { "@id": "#alice" } } },
        ],
      }),
    });
    expect(splitSingleObjBreadcrumbEditor.author.name).toBe("Unknown Author");

    // ItemList with @id-referenced ListItem or string @id item does not block the editor's own author profile
    for (const extraNodes of [
      [
        { "@type": "ItemList", itemListElement: [{ "@id": "#li-1" }] },
        {
          "@type": "ListItem",
          "@id": "#li-1",
          position: 1,
          item: { "@type": "CreativeWork", headline: "Story Alice Edited", editor: { "@id": "#alice" } },
        },
      ],
      [
        { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: "#work-1" }] },
        { "@type": "CreativeWork", "@id": "#work-1", headline: "Story Alice Edited", editor: { "@id": "#alice" } },
      ],
      [
        { "@type": "ItemList", itemListElement: ["#work-1"] },
        { "@type": "CreativeWork", "@id": "#work-1", headline: "Story Alice Edited", editor: { "@id": "#alice" } },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
            ...extraNodes,
          ],
        }),
      });
      expect(res.author.name).toBe("Alice Editor");
    }

    // @id-referenced ItemList NewsArticles neither leak as root current article on section pages nor crowd out a URL-less main article
    const listedIdArticleNoLeak = parseHtml({
      pageUrl: "https://example.com/section/news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ItemList",
            itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-art" } }],
          },
          {
            "@type": "NewsArticle",
            "@id": "#listed-art",
            headline: "Listed Story",
            mainEntityOfPage: { "@id": "#listed-page" },
            author: { "@type": "Person", name: "Bob Listed", url: "https://example.com/authors/bob" },
          },
          { "@type": "WebPage", "@id": "#listed-page", name: "Listed Page" },
        ],
      }),
    });
    expect(listedIdArticleNoLeak.author.name).toBe("Unknown Author");

    const listedIdArticleDoesNotCrowdMain = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            headline: "Main Story A",
            author: { "@type": "Person", name: "Alice Main", url: "https://example.com/authors/alice" },
          },
          {
            "@type": "ItemList",
            itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#related-1" } }],
          },
          {
            "@type": "NewsArticle",
            "@id": "#related-1",
            url: "https://example.com/stories/story-b",
            headline: "Related Story B",
            author: { "@type": "Person", name: "Bob Related", url: "https://example.com/authors/bob" },
          },
        ],
      }),
    });
    expect(listedIdArticleDoesNotCrowdMain.author.name).toBe("Alice Main");

    // Split articleCandidate prefers explicit url over mainEntityOfPage regardless of fragment order
    const splitArticleUrlPrecedence = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "NewsArticle", "@id": "#art", headline: "Story A", mainEntityOfPage: { "@id": "#other-page" } },
          {
            "@id": "#art",
            url: "https://example.com/stories/story-a",
            author: { "@type": "Person", name: "Alice Main", url: "https://example.com/authors/alice" },
          },
          { "@type": "WebPage", "@id": "#other-page", url: "https://example.com/stories/story-b" },
        ],
      }),
    });
    expect(splitArticleUrlPrecedence.author.name).toBe("Alice Main");
    expect(splitArticleUrlPrecedence.articles).toEqual([
      { title: "Story A", url: "https://example.com/stories/story-a" },
    ]);

    // External CreativeWork url takes precedence over current-page mainEntityOfPage for editor role scoping
    const externalWorkUrlPrecedence = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Editor", url: "https://example.com/authors/alice" },
          { "@type": "WebPage", "@id": "#webpage", url: "https://example.com/authors/alice" },
          {
            "@type": "CreativeWork",
            url: "https://example.com/stories/story-b",
            mainEntityOfPage: { "@id": "#webpage" },
            editor: { "@id": "#alice" },
          },
        ],
      }),
    });
    expect(externalWorkUrlPrecedence.author.name).toBe("Alice Editor");

    // Array mainEntityOfPage and unresolved blank-node mainEntityOfPage preserve sole root article resolution
    const arrayMainEntityArticle = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        headline: "Array MainEntity",
        mainEntityOfPage: ["https://example.com/stories/story-a"],
        author: { "@type": "Person", name: "Alice Array", url: "https://example.com/authors/alice" },
      }),
    });
    expect(arrayMainEntityArticle.author.name).toBe("Alice Array");
    expect(arrayMainEntityArticle.articles).toEqual([
      { title: "Array MainEntity", url: "https://example.com/stories/story-a" },
    ]);

    const blankNodeMainEntityArticle = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        headline: "Blank MainEntity",
        mainEntityOfPage: { "@id": "_:b0" },
        author: { "@type": "Person", name: "Alice Blank", url: "https://example.com/authors/alice" },
      }),
    });
    expect(blankNodeMainEntityArticle.author.name).toBe("Alice Blank");

    // Absolute and root-relative same-page fragment @ids in mainEntityOfPage do not promote listed/related articles
    const absFragListing = parseHtml({
      pageUrl: "https://example.com/section/news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ItemList",
            itemListElement: [
              { "@type": "ListItem", position: 1, item: { "@id": "https://example.com/section/news#listed-art" } },
            ],
          },
          {
            "@type": "NewsArticle",
            "@id": "https://example.com/section/news#listed-art",
            headline: "Listed Story",
            mainEntityOfPage: { "@id": "https://example.com/section/news#listed-page" },
            author: { "@type": "Person", name: "Bob Listed", url: "https://example.com/authors/bob" },
          },
          { "@type": "WebPage", "@id": "https://example.com/section/news#listed-page", name: "Listed Page" },
        ],
      }),
    });
    expect(absFragListing.author.name).toBe("Unknown Author");

    const absFragProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#alice", name: "Alice Profile", url: "https://example.com/authors/alice" },
          {
            "@type": "ItemList",
            itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-art" } }],
          },
          {
            "@type": "NewsArticle",
            "@id": "#listed-art",
            headline: "Listed Story",
            mainEntityOfPage: "/authors/alice#listed-page",
            author: { "@type": "Person", name: "Bob Listed", url: "https://example.com/authors/bob" },
          },
        ],
      }),
    });
    expect(absFragProfile.author.name).toBe("Alice Profile");

    const absFragStory = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/stories/story-a",
            headline: "Main Story A",
            author: { "@type": "Person", name: "Alice Main", url: "https://example.com/authors/alice" },
          },
          {
            "@type": "ItemList",
            itemListElement: [
              { "@type": "ListItem", position: 1, item: { "@id": "https://example.com/stories/story-a#related-art" } },
            ],
          },
          {
            "@type": "NewsArticle",
            "@id": "https://example.com/stories/story-a#related-art",
            headline: "Related Story B",
            mainEntityOfPage: { "@id": "https://example.com/stories/story-a#related-page" },
            author: { "@type": "Person", name: "Bob Related", url: "https://example.com/authors/bob" },
          },
          { "@type": "WebPage", "@id": "https://example.com/stories/story-a#related-page", name: "Related Page" },
        ],
      }),
    });
    expect(absFragStory.author.name).toBe("Alice Main");

    // mainEntityOfPage object with url: null still allows sole root article fallback
    const nullUrlMainEntity = parseHtml({
      pageUrl: "https://example.com/stories/story-a",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        headline: "Null URL MainEntity",
        mainEntityOfPage: { "@type": "WebPage", "@id": "#webpage", url: null },
        author: { "@type": "Person", name: "Alice Null", url: "https://example.com/authors/alice" },
      }),
    });
    expect(nullUrlMainEntity.author.name).toBe("Alice Null");

    // ItemList-referenced WebPage and ProfilePage nodes do not promote listed people as the current page author
    const listedWebPageMainEntity = parseHtml({
      pageUrl: "https://example.com/section/news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ItemList",
            itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-page" } }],
          },
          { "@type": "WebPage", "@id": "#listed-page", mainEntity: { "@id": "#bob" } },
          { "@type": "Person", "@id": "#bob", name: "Bob Listed" },
          {
            "@type": "NewsArticle",
            url: "https://example.com/stories/story-1",
            headline: "S1",
            author: { "@id": "#bob" },
          },
        ],
      }),
    });
    expect(listedWebPageMainEntity.author.name).toBe("Unknown Author");

    const listedProfilePageMainEntity = parseHtml({
      pageUrl: "https://example.com/authors",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ItemList",
            itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-pp" } }],
          },
          { "@type": "ProfilePage", "@id": "#listed-pp", mainEntity: { "@type": "Person", name: "Bob Listed" } },
        ],
      }),
    });
    expect(listedProfilePageMainEntity.author.name).toBe("Unknown Author");

    // ItemList-referenced ProfilePage, WebPage, or direct Person @id does not leak via rootProfile on non-directory pages
    for (const [itemRef, extraNodes] of [
      ["#listed-pp", [{ "@type": "ProfilePage", "@id": "#listed-pp", mainEntity: { "@id": "#bob" } }]],
      ["#listed-wp", [{ "@type": "WebPage", "@id": "#listed-wp", mainEntity: { "@id": "#bob" } }]],
      ["#listed-wp-str", [{ "@type": "WebPage", "@id": "#listed-wp-str", mainEntity: "#bob" }]],
      ["#bob", []],
    ] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/section/news",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": itemRef } }] },
            ...extraNodes,
            { "@type": "Person", "@id": "#bob", name: "Bob Listed" },
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Current-page ProfilePage or WebPage with explicit matching url still resolves even when also referenced from an ItemList
    for (const pageType of ["ProfilePage", "WebPage"] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": pageType,
              "@id": "#alice-pp",
              url: "https://example.com/authors/alice",
              mainEntity: { "@type": "Person", name: "Alice Current" },
            },
            {
              "@type": "ItemList",
              itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#alice-pp" } }],
            },
          ],
        }),
      });
      expect(res.author.name).toBe("Alice Current");
    }

    // ItemList -> WebPage -> string mainEntity "#listed-art" does not promote the listed article's author
    const listedWebPageStringMainEntityArticle = parseHtml({
      pageUrl: "https://example.com/section/news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ItemList",
            itemListElement: [
              { "@type": "ListItem", position: 1, item: { "@type": "WebPage", mainEntity: "#listed-art" } },
            ],
          },
          {
            "@type": "NewsArticle",
            "@id": "#listed-art",
            headline: "Listed Story",
            author: { "@type": "Person", name: "Bob Listed", url: "https://example.com/authors/bob" },
          },
        ],
      }),
    });
    expect(listedWebPageStringMainEntityArticle.author.name).toBe("Unknown Author");

    // Current-page WebPage referenced by an ItemList preserves its root NewsArticle mainEntity (string or object ref)
    for (const mainEntity of ["#story", { "@id": "#story" }] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/news/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "WebPage", "@id": "#page", url: "https://example.com/news/story-1", mainEntity },
            {
              "@type": "NewsArticle",
              "@id": "#story",
              headline: "Current Story",
              author: { "@type": "Person", name: "Alice Current" },
            },
            { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#page" } }] },
          ],
        }),
      });
      expect(res.author.name).toBe("Alice Current");
    }

    // Fragmentless @id matching pageUrl preserves current-page ProfilePage and WebPage even when also referenced by an ItemList
    for (const pageType of ["ProfilePage", "WebPage"] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": pageType,
              "@id": "https://example.com/authors/alice",
              mainEntity: { "@type": "Person", name: "Alice Current" },
            },
            {
              "@type": "ItemList",
              itemListElement: [
                { "@type": "ListItem", position: 1, item: { "@id": "https://example.com/authors/alice" } },
              ],
            },
          ],
        }),
      });
      expect(res.author.name).toBe("Alice Current");
    }

    // ItemList non-article string author links, external non-article authors, and multi-hop string mainEntity chains stay isolated
    for (const graph of [
      [
        {
          "@type": "ItemList",
          itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-vid" } }],
        },
        { "@type": "VideoObject", "@id": "#listed-vid", name: "Clip", author: "#bob" },
        { "@type": "Person", "@id": "#bob", name: "Bob Listed" },
      ],
      [
        { "@type": "VideoObject", url: "https://example.com/videos/clip-1", name: "Clip", author: { "@id": "#bob" } },
        { "@type": "Person", "@id": "#bob", name: "Bob Listed" },
      ],
      [
        { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-wp" } }] },
        { "@type": "WebPage", "@id": "#listed-wp", mainEntity: "#listed-pp" },
        { "@type": "ProfilePage", "@id": "#listed-pp", mainEntity: "#bob" },
        { "@type": "Person", "@id": "#bob", name: "Bob Listed" },
      ],
      [
        { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-wp" } }] },
        { "@type": "WebPage", "@id": "#listed-wp", mainEntity: "#listed-pp" },
        { "@type": "WebPage", "@id": "#listed-pp", mainEntity: "#listed-art" },
        {
          "@type": "NewsArticle",
          "@id": "#listed-art",
          headline: "Listed Story",
          author: { "@type": "Person", name: "Bob Listed" },
        },
      ],
      [
        { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "#listed-wp" } }] },
        { "@type": "WebPage", "@id": "#listed-wp", mainEntity: "#bob" },
        { "@type": "Person", "@id": "#bob", name: "Bob Listed", url: "https://example.com/section/news" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/section/news",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Author profile with URL-less sole root Person + ItemList of articles referencing that Person still resolves
    const authorProfileWithItemListArticles = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "https://example.com/authors/alice#person", name: "Alice Writer" },
          {
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                item: {
                  "@type": "NewsArticle",
                  headline: "Story 1",
                  url: "https://example.com/news/story-1",
                  author: { "@id": "https://example.com/authors/alice#person" },
                },
              },
            ],
          },
        ],
      }),
    });
    expect(authorProfileWithItemListArticles.author.name).toBe("Alice Writer");
    expect(authorProfileWithItemListArticles.review).toEqual([]);

    // Split ListItem with current-page url still isolates its listed article
    const splitListItemWithPageUrl = parseHtml({
      pageUrl: "https://example.com/section/news",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "ItemList", itemListElement: [{ "@id": "#li-1" }] },
          { "@type": "ListItem", "@id": "#li-1" },
          { "@id": "#li-1", url: "https://example.com/section/news", item: { "@id": "#art-1" } },
          {
            "@type": "NewsArticle",
            "@id": "#art-1",
            headline: "Listed Story",
            author: { "@type": "Person", name: "Bob Listed" },
          },
        ],
      }),
    });
    expect(splitListItemWithPageUrl.author.name).toBe("Unknown Author");

    // Split Person with collective-directory or homepage url does not bypass rootProfile guard
    for (const badUrl of ["https://example.com/team", "https://example.com/"]) {
      const splitStaff = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "#staff", name: "Editorial Staff" },
            { "@id": "#staff", url: badUrl },
          ],
        }),
      });
      expect(splitStaff.author.name).toBe("Unknown Author");
    }

    // Root Person with non-matching fragmentless HTTP @id does not promote via URL-less rootProfile fallback, while WebPage.mainEntity still resolves
    const otherAuthorIdOnProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/stories/bob-story",
            headline: "Bob Story",
            author: { "@id": "https://example.com/authors/bob" },
          },
          { "@type": "Person", "@id": "https://example.com/authors/bob", name: "Bob Other" },
        ],
      }),
    });
    expect(otherAuthorIdOnProfile.author.name).toBe("Unknown Author");

    const webPageMainEntityOpaqueId = parseHtml({
      pageUrl: "https://example.com/about-alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            url: "https://example.com/about-alice",
            mainEntity: { "@id": "https://example.com/entities/42" },
          },
          { "@type": "Person", "@id": "https://example.com/entities/42", name: "Alice MainEntity" },
        ],
      }),
    });
    expect(webPageMainEntityOpaqueId.author.name).toBe("Alice MainEntity");

    // Fragmented non-page HTTP @ids do not promote via URL-less rootProfile fallback, while Yoast site-root fragments still resolve
    for (const id of [
      "https://example.com/authors/bob#person",
      "https://example.com/authors/bob#",
      "https://example.com/stories/bob-story#author",
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/stories/bob-story",
              headline: "Bob Story",
              author: { "@id": id },
            },
            { "@type": "Person", "@id": id, name: "Bob Other" },
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    const yoastSiteRootFragment = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [{ "@type": "Person", "@id": "https://example.com/#/schema/person/4f8a9c2e", name: "Alice Yoast" }],
      }),
    });
    expect(yoastSiteRootFragment.author.name).toBe("Alice Yoast");

    // Non-string and non-HTTP url values do not fall back to URL-less rootProfile or currentWebPage promotion
    for (const url of [
      ["https://example.com/authors/bob"],
      { "@id": "https://example.com/authors/bob" },
      "mailto:bob@example.com",
    ]) {
      const single = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({ "@context": "https://schema.org", "@type": "Person", name: "Bob Other", url }),
      });
      const split = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "Person", "@id": "#bob", name: "Bob Other" },
            { "@id": "#bob", url },
          ],
        }),
      });
      expect(single.author.name).toBe("Unknown Author");
      expect(split.author.name).toBe("Unknown Author");
    }

    const webPageArrayUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            url: ["https://example.com/other-page"],
            mainEntity: { "@type": "Person", name: "Other Person" },
          },
        ],
      }),
    });
    expect(webPageArrayUrl.author.name).toBe("Unknown Author");

    // Query-paginated and view-parameterized author profile headings reconcile with JSON-LD ProfilePage
    for (const [pageUrl, head] of [
      ["https://example.com/authors/alice?page=2", ""],
      [
        "https://example.com/authors/alice?sort=recent",
        '<link rel="canonical" href="https://example.com/authors/alice">',
      ],
    ] as const) {
      const res = parseHtml({
        pageUrl,
        html: `${head}<main class="author-profile"><h1><a href="https://example.com/authors/alice">Alice Reporter</a></h1></main>${ld(
          {
            "@context": "https://schema.org",
            "@type": "ProfilePage",
            mainEntity: {
              "@type": "Person",
              name: "Alice Reporter",
              url: "https://example.com/authors/alice",
              email: "alice@example.org",
            },
          },
        )}`,
      });
      expect(res.author.name).toBe("Alice Reporter");
      expect(res.author.email).toBe("alice@example.org");
      expect(res.review).toEqual([]);
    }

    // Parameterized or paginated profile heading links normalize cleanly without breaking JSON-LD reconciliation
    for (const [pageUrl, href] of [
      ["https://example.com/authors/alice", "https://example.com/authors/alice?sort=recent"],
      ["https://example.com/authors/alice", "https://example.com/authors/alice?page=1"],
      ["https://example.com/authors/alice", "https://example.com/authors/alice/page/1"],
      ["https://example.com/authors/alice?sort=oldest", "https://example.com/authors/alice?sort=recent"],
    ] as const) {
      const res = parseHtml({
        pageUrl,
        html: `<main class="author-profile"><h1><a href="${href}">Alice Reporter</a></h1></main>${ld({
          "@context": "https://schema.org",
          "@type": "ProfilePage",
          mainEntity: {
            "@type": "Person",
            name: "Alice Reporter",
            url: "https://example.com/authors/alice",
            email: "alice@example.org",
          },
        })}`,
      });
      expect(res.author.name).toBe("Alice Reporter");
      expect(res.author.email).toBe("alice@example.org");
      expect(res.review).toEqual([]);
    }

    // Collective-directory and cross-origin fragmented @ids do not bypass anyFragmentHasNonPageIdUrl
    for (const id of [
      "https://example.com/authors#bob",
      "https://example.com/staff#bob",
      "https://other.example/team#bob",
      "https://other.example/#/schema/person/1",
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/stories/bob-story",
              headline: "Bob Story",
              author: { "@id": id },
            },
            { "@type": "Person", "@id": id, name: "Bob Other" },
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Non-string and non-HTTP url values block rootIdMatchesPage, split WebPage, and external role containers
    for (const url of [
      ["https://example.com/authors/bob"],
      { "@id": "https://example.com/authors/bob" },
      "mailto:bob@example.com",
    ]) {
      const r = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@type": "Person",
          "@id": "https://example.com/authors/alice",
          name: "Bob Other",
          url,
        }),
      });
      expect(r.author.name).toBe("Unknown Author");
    }

    const splitWebPageUnparsedUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": "#wp",
            url: "https://example.com/stories/story-1",
            mainEntity: { "@type": "Person", name: "Other Person" },
          },
          { "@id": "#wp", url: ["https://example.com/other-page"] },
        ],
      }),
    });
    expect(splitWebPageUnparsedUrl.author.name).toBe("Unknown Author");

    const externalWorkArrayUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "CreativeWork", url: ["https://example.com/other-work"], author: { "@id": "#bob" } },
          { "@type": "Person", "@id": "#bob", name: "Bob Other" },
        ],
      }),
    });
    expect(externalWorkArrayUrl.author.name).toBe("Unknown Author");

    // Differently-named co-authors with distinct @ids sharing a fragmentless individual profile URL are quarantined, while distinct fragment anchors stay allowed
    const sharedProfileCoAuthorsWithIds = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint Report",
        author: [
          { "@type": "Person", "@id": "#a1", name: "Alice Smith", url: "https://example.com/authors/shared" },
          { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/authors/shared" },
        ],
      }),
    });
    expect(sharedProfileCoAuthorsWithIds.authors).toEqual([]);

    const distinctFragmentCoAuthorsWithIds = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint Report",
        author: [
          { "@type": "Person", "@id": "#a1", name: "Alice Smith", url: "https://example.com/about#alice" },
          { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/about#bob" },
        ],
      }),
    });
    expect(distinctFragmentCoAuthorsWithIds.authors.map((a) => a.name)).toEqual(["Alice Smith", "Bob Jones"]);

    // Symmetrical page-scope normalization keeps multi-block DOM profiles, parameterized JSON-LD, and unlinked paginated profiles aligned
    const twoProfileBlocksParam = parseHtml({
      pageUrl: "https://example.com/authors/alice?sort=recent",
      html: `<header class="author-profile"><h1><a href="/authors/alice?sort=recent">Alice Reporter</a></h1></header>
             <section class="author-profile"><h2>Alice Reporter</h2><p class="author-bio">Investigative journalist covering climate policy.</p></section>`,
    });
    expect(twoProfileBlocksParam.author.name).toBe("Alice Reporter");
    expect(twoProfileBlocksParam.author.bio).toBe("Investigative journalist covering climate policy.");
    expect(twoProfileBlocksParam.review).toEqual([]);

    const paramLdAndDom = parseHtml({
      pageUrl: "https://example.com/authors/alice?sort=recent",
      html: `<main class="author-profile"><h1><a href="/authors/alice?sort=recent">Alice Reporter</a></h1></main>${ld({
        "@context": "https://schema.org",
        "@type": "ProfilePage",
        mainEntity: {
          "@type": "Person",
          name: "Alice Reporter",
          url: "https://example.com/authors/alice?sort=recent",
          email: "alice@example.org",
        },
      })}`,
    });
    expect(paramLdAndDom.author.name).toBe("Alice Reporter");
    expect(paramLdAndDom.author.email).toBe("alice@example.org");
    expect(paramLdAndDom.review).toEqual([]);

    const unlinkedPaginatedProfile = parseHtml({
      pageUrl: "https://example.com/authors/alice/page/2",
      html: `<link rel="canonical" href="https://example.com/authors/alice"><main class="author-profile"><h1>Alice Reporter</h1></main>${ld(
        {
          "@context": "https://schema.org",
          "@type": "ProfilePage",
          mainEntity: {
            "@type": "Person",
            name: "Alice Reporter",
            url: "https://example.com/authors/alice",
            email: "alice@example.org",
          },
        },
      )}`,
    });
    expect(unlinkedPaginatedProfile.author.name).toBe("Alice Reporter");
    expect(unlinkedPaginatedProfile.author.email).toBe("alice@example.org");
    expect(unlinkedPaginatedProfile.review).toEqual([]);

    // Non-root paginated/view-param site-root fragments do not bypass anyFragmentHasNonPageIdUrl
    for (const id of [
      "https://example.com/page/2#bob",
      "https://example.com/?page=2#bob",
      "https://example.com/?sort=recent#bob",
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/authors/alice",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/stories/bob-story",
              headline: "Bob Story",
              author: { "@id": id },
            },
            { "@type": "Person", "@id": id, name: "Bob Other" },
          ],
        }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Split/unparsed URL values across CreativeWork, NewsArticle, and Person do not bypass URL guards
    const splitCwMixedUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CreativeWork",
            "@id": "#cw",
            url: "https://example.com/stories/story-1",
            author: { "@id": "#bob" },
          },
          { "@id": "#cw", url: ["https://example.com/other-work"] },
          { "@type": "Person", "@id": "#bob", name: "Bob Other" },
        ],
      }),
    });
    expect(splitCwMixedUrl.author.name).toBe("Unknown Author");

    const cwUnparsedMainEntityUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CreativeWork",
            mainEntityOfPage: { url: ["https://example.com/other-work"] },
            author: { "@id": "#bob" },
          },
          { "@type": "Person", "@id": "#bob", name: "Bob Other" },
        ],
      }),
    });
    expect(cwUnparsedMainEntityUrl.author.name).toBe("Unknown Author");

    const splitArticleUnparsedUrl = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            "@id": "#art",
            url: ["https://example.com/stories/other"],
            headline: "Other",
            author: { "@type": "Person", name: "Bob Other" },
          },
          { "@id": "#art", mainEntityOfPage: "https://example.com/stories/story-1" },
        ],
      }),
    });
    expect(splitArticleUnparsedUrl.author.name).toBe("Unknown Author");

    const splitPersonUnparsedUrl = parseHtml({
      pageUrl: "https://example.com/authors/alice",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Person", "@id": "#p", name: "Bob Other", url: "https://example.com/authors/alice" },
          { "@type": "Person", "@id": "#p", url: ["https://example.com/authors/bob"] },
        ],
      }),
    });
    expect(splitPersonUnparsedUrl.author.name).toBe("Unknown Author");

    // Bare trailing # and view/pagination URL variants still quarantine differently-named co-authors on the same profile
    for (const url2 of [
      "https://example.com/authors/shared#",
      "https://example.com/authors/shared?page=1",
      "https://example.com/authors/shared/page/1",
      "https://example.com/authors/shared?sort=recent",
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://example.com/stories/story-1",
          headline: "Joint Report",
          author: [
            { "@type": "Person", "@id": "#a1", name: "Alice Smith", url: "https://example.com/authors/shared" },
            { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: url2 },
          ],
        }),
      });
      expect(res.authors).toEqual([]);
    }

    // Unparsed mainEntityOfPage URLs (referenced, mixed, split, or nested array) are rejected across NewsArticle and CreativeWork
    for (const graph of [
      [
        { "@type": "WebPage", "@id": "#other-page", url: ["https://example.com/stories/other"] },
        {
          "@type": "NewsArticle",
          mainEntityOfPage: { "@id": "#other-page" },
          headline: "Other",
          author: { "@type": "Person", name: "Bob Other" },
        },
      ],
      [
        { "@type": "WebPage", "@id": "#other-page", url: ["https://example.com/other-work"] },
        { "@type": "CreativeWork", mainEntityOfPage: "#other-page", author: { "@id": "#bob" } },
        { "@type": "Person", "@id": "#bob", name: "Bob Other" },
      ],
      [
        { "@type": "WebPage", "@id": "#wp", url: "https://example.com/stories/story-1" },
        {
          "@type": "NewsArticle",
          mainEntityOfPage: { "@id": "#wp", url: ["https://example.com/stories/other"] },
          headline: "Other",
          author: { "@type": "Person", name: "Bob Other" },
        },
      ],
      [
        {
          "@type": "NewsArticle",
          "@id": "#art",
          mainEntityOfPage: "https://example.com/stories/story-1",
          headline: "Other",
          author: { "@type": "Person", name: "Bob Other" },
        },
        { "@id": "#art", mainEntityOfPage: { url: ["https://example.com/stories/other"] } },
      ],
      [
        { "@type": "CreativeWork", mainEntityOfPage: [["https://example.com/other-work"]], author: { "@id": "#bob" } },
        { "@type": "Person", "@id": "#bob", name: "Bob Other" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // Split Person claiming multiple #fragment URLs on the same base path still collides with co-authors claiming any of those fragments
    const splitPersonCollidingFragmentCoAuthor = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "NewsArticle",
            url: "https://example.com/stories/story-1",
            headline: "Joint Report",
            author: [{ "@id": "#a1" }, { "@id": "#a2" }],
          },
          { "@type": "Person", "@id": "#a1", name: "Alice Smith", url: "https://example.com/authors/shared#alice" },
          { "@type": "Person", "@id": "#a1", url: "https://example.com/authors/shared#bob" },
          { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/authors/shared#bob" },
        ],
      }),
    });
    expect(splitPersonCollidingFragmentCoAuthor.authors).toEqual([]);

    // Fragmentless HTTP @ids with view/pagination params still trigger co-author conflict checks without self-colliding
    const paginatedIdCoAuthorConflict = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint Report",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/shared?page=2",
            name: "Alice Smith",
            url: "https://example.com/authors/alice",
          },
          { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/authors/shared" },
        ],
      }),
    });
    expect(paginatedIdCoAuthorConflict.authors).toEqual([]);

    const paginatedIdSameNameFragmentConflict = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint Report",
        author: [
          { "@type": "Person", "@id": "https://example.com/authors/alice?page=2", name: "Alice Smith" },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alice#a2",
            name: "Alice Smith",
            url: "https://example.com/authors/other",
          },
        ],
      }),
    });
    expect(paginatedIdSameNameFragmentConflict.authors).toEqual([]);

    const paginatedIdNoSelfConflict = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint Report",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alice?page=2",
            name: "Alice Smith",
            url: "https://example.com/authors/alice",
          },
          { "@type": "Person", "@id": "#bob", name: "Bob Jones", url: "https://example.com/authors/bob" },
        ],
      }),
    });
    expect(paginatedIdNoSelfConflict.authors.map((a) => a.name)).toEqual(["Alice Smith", "Bob Jones"]);

    // Fragmented HTTP @ids collide against exact claimed url#fragment and paginated @id#fragment variants
    for (const authors of [
      [
        {
          "@type": "Person",
          "@id": "https://example.com/authors/shared#alice",
          name: "Alice Smith",
          url: "https://example.com/authors/alice",
        },
        { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/authors/shared#alice" },
      ],
      [
        { "@type": "Person", "@id": "https://example.com/authors/shared?page=2#alice", name: "Alice Smith" },
        { "@type": "Person", "@id": "https://example.com/authors/shared#alice", name: "Bob Jones" },
      ],
      [
        { "@type": "Person", "@id": "https://example.com/authors/shared?page=2#alice", name: "Alice Smith" },
        { "@type": "Person", "@id": "#a2", name: "Bob Jones", url: "https://example.com/authors/shared#alice" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://example.com/stories/story-1",
          headline: "Joint Report",
          author: authors,
        }),
      });
      expect(res.authors).toEqual([]);
    }

    // Non-string @id inside mainEntityOfPage object is treated as unparsed for NewsArticle and CreativeWork
    for (const graph of [
      [
        {
          "@type": "NewsArticle",
          mainEntityOfPage: { "@type": "WebPage", "@id": ["https://example.com/stories/other-story"] },
          headline: "Other Story",
          author: { "@type": "Person", name: "Bob Other" },
        },
      ],
      [
        {
          "@type": "CreativeWork",
          mainEntityOfPage: { "@type": "WebPage", "@id": ["https://example.com/other-work"] },
          author: { "@id": "#bob" },
        },
        { "@type": "Person", "@id": "#bob", name: "Bob Other", url: "https://example.com/stories/story-1" },
      ],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({ "@context": "https://schema.org", "@graph": graph }),
      });
      expect(res.author.name).toBe("Unknown Author");
    }

    // personUrlInfoFor deduplicates page-scope-equivalent profile URLs on split Person nodes regardless of fragment order
    for (const urls of [
      ["https://example.com/authors/alice", "https://example.com/authors/alice?page=2"],
      ["https://example.com/authors/alice?page=2", "https://example.com/authors/alice"],
    ] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/stories/story-1",
              headline: "Story",
              author: { "@id": "urn:person:1" },
            },
            { "@type": "Person", "@id": "urn:person:1", name: "Alice Smith" },
            { "@type": "Person", "@id": "urn:person:1", url: urls[0] },
            { "@type": "Person", "@id": "urn:person:1", url: urls[1] },
          ],
        }),
      });
      expect(res.provenance.filter((p) => p.field === "author.name").map((p) => p.entity)).toEqual([
        "https://example.com/authors/alice",
      ]);
    }

    // Unparsed / non-string / non-HTTP @id does not bypass current-page guards on WebPage, CreativeWork, or root Person
    for (const badId of [
      ["https://example.com/other-page"],
      123,
      "mailto:other@example.com",
      "https://user:pass@example.com/other-page",
    ]) {
      expect(
        parseHtml({
          pageUrl: "https://example.com/authors/alice",
          html: ld({
            "@context": "https://schema.org",
            "@graph": [{ "@type": "WebPage", "@id": badId, mainEntity: { "@type": "Person", name: "Bob Other" } }],
          }),
        }).author.name,
      ).toBe("Unknown Author");

      expect(
        parseHtml({
          pageUrl: "https://example.com/stories/story-1",
          html: ld({
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "CreativeWork", "@id": badId, author: { "@id": "#bob" } },
              { "@type": "Person", "@id": "#bob", name: "Bob Other", url: "https://example.com/stories/story-1" },
            ],
          }),
        }).author.name,
      ).toBe("Unknown Author");

      expect(
        parseHtml({
          pageUrl: "https://example.com/authors/alice",
          html: ld({ "@context": "https://schema.org", "@type": "Person", "@id": badId, name: "Bob Other" }),
        }).author.name,
      ).toBe("Unknown Author");
    }

    // Valid graph-only / empty @ids still allow root Person on its profile page
    for (const validGraphId of ["#local", "urn:person:1", "_:b0", null, ""]) {
      expect(
        parseHtml({
          pageUrl: "https://example.com/authors/alice",
          html: ld({ "@context": "https://schema.org", "@type": "Person", "@id": validGraphId, name: "Alice Good" }),
        }).author.name,
      ).toBe("Alice Good");
    }

    // Split Person upgrades paginated and paginated-fragment explicit profile URLs to clean fallbackUrl
    for (const [url1, url2, expectedEntity] of [
      [
        "https://example.com/authors/alice?page=2#bio",
        "https://example.com/authors/alice",
        "https://example.com/authors/alice",
      ],
      [
        "https://example.com/authors/alice?page=2",
        "https://example.com/authors/alice",
        "https://example.com/authors/alice",
      ],
      [
        "https://example.com/authors/alice?page=2#bio",
        "https://example.com/authors/alice#bio",
        "https://example.com/authors/alice#bio",
      ],
    ] as const) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "NewsArticle",
              url: "https://example.com/stories/story-1",
              headline: "Story",
              author: { "@id": "urn:person:1" },
            },
            { "@type": "Person", "@id": "urn:person:1", name: "Alice Smith", url: url1 },
            { "@type": "Person", "@id": "urn:person:1", url: url2 },
          ],
        }),
      });
      expect(res.provenance.filter((p) => p.field === "author.name").map((p) => p.entity)).toEqual([expectedEntity]);
    }

    // Same-name co-author conflict: claimed profile URL (or URL-less fragmented @id) vs fragmented @id + other url in either order
    const urlClaimant = {
      "@type": "Person",
      "@id": "#a1",
      name: "Alice Smith",
      url: "https://example.com/authors/alice",
    };
    const noUrlFragmentClaimant = {
      "@type": "Person",
      "@id": "https://example.com/authors/alice#a1",
      name: "Alice Smith",
    };
    const fragmentedOtherUrl = {
      "@type": "Person",
      "@id": "https://example.com/authors/alice#a2",
      name: "Alice Smith",
      url: "https://example.com/authors/other",
    };
    for (const authors of [
      [urlClaimant, fragmentedOtherUrl],
      [fragmentedOtherUrl, urlClaimant],
      [noUrlFragmentClaimant, fragmentedOtherUrl],
      [fragmentedOtherUrl, noUrlFragmentClaimant],
    ]) {
      const res = parseHtml({
        pageUrl: "https://example.com/stories/story-1",
        html: ld({
          "@context": "https://schema.org",
          "@type": "NewsArticle",
          url: "https://example.com/stories/story-1",
          headline: "Joint",
          author: authors,
        }),
      });
      expect(res.authors).toEqual([]);
    }

    // Self-consistent fragmented @id + matching profile url does not self-conflict
    const selfConsistent = parseHtml({
      pageUrl: "https://example.com/stories/story-1",
      html: ld({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        url: "https://example.com/stories/story-1",
        headline: "Joint",
        author: [
          {
            "@type": "Person",
            "@id": "https://example.com/authors/alice#a1",
            name: "Alice Smith",
            url: "https://example.com/authors/alice",
          },
          {
            "@type": "Person",
            "@id": "https://example.com/authors/bob#b1",
            name: "Bob Jones",
            url: "https://example.com/authors/bob",
          },
        ],
      }),
    });
    expect(selfConsistent.authors.map((x) => x.name)).toEqual(["Alice Smith", "Bob Jones"]);
  });
});
