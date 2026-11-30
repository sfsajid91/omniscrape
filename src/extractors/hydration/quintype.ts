import type { PageContext } from "../../core/context";
import type { ExtractedData, ValueEvidence } from "../../core/evidence";
import { emailAddress, httpUrl, isRecord, personName, text } from "../../values";

export function publisherNamespace(context: PageContext): string {
  try {
    return new URL(context.pageUrl).host.toLowerCase();
  } catch {
    return "unknown-publisher";
  }
}

export function quintypeRoot(value: unknown, path: string): { value: unknown; path: string } {
  if (isRecord(value) && isRecord(value.qt) && value.qt.data !== undefined)
    return { value: value.qt.data, path: `${path}.qt.data` };
  if (isRecord(value) && value.data !== undefined) return { value: value.data, path: `${path}.data` };
  return { value, path };
}

function addField(
  out: ExtractedData,
  field: string,
  value: string | number,
  source: string,
  sourcePath: string,
  scope: ValueEvidence["scope"],
): void {
  out.fields.push({
    field,
    value,
    evidence: { source: `hydration:${source}`, sourcePath, scope, confidence: "medium" },
  });
}

function normalizeId(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

export function correlateQuintypeCollectionEntities(
  root: unknown,
  rootPath: string,
  sourceName: string,
  context: PageContext,
  out: ExtractedData,
): void {
  if (!isRecord(root)) return;
  const authorObj = isRecord(root.author) ? root.author : undefined;
  const authorId = authorObj ? normalizeId(authorObj.id) : undefined;
  const authorName = authorObj ? personName(authorObj.name ?? authorObj["author-name"]) : undefined;

  const explicitUrl = authorObj
    ? [authorObj.profileUrl, authorObj.url, authorObj["author-url"]]
        .map((v) => httpUrl(v, context.baseUrl))
        .find(Boolean)
    : undefined;
  let rootSlug = authorObj ? text(authorObj.slug) : undefined;
  if (!rootSlug && explicitUrl) {
    try {
      rootSlug = new URL(explicitUrl).pathname.split("/").filter(Boolean).at(-1);
    } catch {}
  }
  const rootIdentity =
    explicitUrl ?? (authorId !== undefined ? `${sourceName}@${publisherNamespace(context)}:${authorId}` : undefined);

  const collectionKey = isRecord(root.authorCollection)
    ? "authorCollection"
    : isRecord(root.collection)
      ? "collection"
      : undefined;
  const collection = collectionKey ? (root[collectionKey] as Record<string, unknown>) : undefined;
  if (!collection || !Array.isArray(collection.items)) return;
  if (collectionKey === "collection" && isRecord(root.story)) return;
  const isAuthorPage = Boolean(authorObj) && !isRecord(root.story);

  const seenAuthorEmails = new Set<string>();
  const seenOwnerEmails = new Set<string>();
  let visitedNodes = 0;
  const maxNodes = context.limits.maxDecodeNodes;
  const maxDepth = context.limits.maxDecodeDepth;
  if (maxDepth < 2) return;

  for (const [itemIndex, item] of collection.items.entries()) {
    if (++visitedNodes > maxNodes) break;
    if (!isRecord(item)) continue;
    const story = isRecord(item.story) ? item.story : undefined;
    if (!story) continue;
    const rawOwnerId = story["owner-id"] ?? story.ownerId;
    const ownerId = normalizeId(rawOwnerId);
    const itemPath = `${rootPath}.${collectionKey}.items[${itemIndex}].story`;

    const candidatesToCheck: Array<{ author: Record<string, unknown>; path: string }> = [];

    if (Array.isArray(story.authors)) {
      for (const [aIdx, a] of story.authors.entries()) {
        if (++visitedNodes > maxNodes) break;
        if (isRecord(a)) candidatesToCheck.push({ author: a, path: `${itemPath}.authors[${aIdx}]` });
      }
    }

    if (maxDepth >= 4 && Array.isArray(story.cards)) {
      for (const [cIdx, card] of story.cards.entries()) {
        if (++visitedNodes > maxNodes) break;
        if (!isRecord(card) || !Array.isArray(card["story-elements"])) continue;
        for (const [eIdx, el] of card["story-elements"].entries()) {
          if (++visitedNodes > maxNodes) break;
          if (!isRecord(el) || !isRecord(el.metadata)) continue;
          const linkedStory = el.metadata["linked-story"];
          if (isRecord(linkedStory) && Array.isArray(linkedStory.authors)) {
            for (const [laIdx, la] of linkedStory.authors.entries()) {
              if (++visitedNodes > maxNodes) break;
              if (isRecord(la)) {
                candidatesToCheck.push({
                  author: la,
                  path: `${itemPath}.cards[${cIdx}].story-elements[${eIdx}].metadata.linked-story.authors[${laIdx}]`,
                });
              }
            }
          }
        }
      }
    }

    for (const { author: cand, path: candPath } of candidatesToCheck) {
      const email = emailAddress(cand.email);
      if (!email) continue;
      const cId = normalizeId(cand.id);

      if (authorId !== undefined && cId !== undefined && String(cId) === String(authorId)) {
        if (!seenAuthorEmails.has(email)) {
          seenAuthorEmails.add(email);
          const name = personName(cand.name) ?? authorName;
          if (name) {
            out.authors.push({
              identity: rootIdentity ?? `${sourceName}@${publisherNamespace(context)}:${cId}`,
              primary: true,
              profile: {
                name,
                id: cId,
                ...(rootSlug ? { slug: rootSlug } : {}),
                email,
                emails: [email],
                socials: [],
              },
              evidence: {
                name: {
                  source: `hydration:${sourceName}`,
                  sourcePath: `${candPath}.name`,
                  scope: "profile",
                  confidence: "high",
                },
                email: {
                  source: `hydration:${sourceName}`,
                  sourcePath: `${candPath}.email`,
                  scope: "profile",
                  confidence: "high",
                },
                id: {
                  source: `hydration:${sourceName}`,
                  sourcePath: `${candPath}.id`,
                  scope: "profile",
                  confidence: "high",
                },
              },
            });
          }
        }
      }

      if (isAuthorPage && ownerId !== undefined && cId !== undefined && String(cId) === String(ownerId)) {
        if (!seenOwnerEmails.has(email)) {
          seenOwnerEmails.add(email);
          addField(out, "editorial.ownerEmail", email, sourceName, `${candPath}.email`, "publisher");
        }
      }
    }
  }
}
