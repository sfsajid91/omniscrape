import {
  isIndividualProfileUrl,
  isPageScopeUrl,
  isSameHostSiteRootUrl,
  normalizedPageScopeUrl,
  type PageContext,
} from "../core/context";
import type { ArticleCandidate, AuthorCandidate, ExtractedData, ValueEvidence } from "../core/evidence";
import { emptyExtraction } from "../core/evidence";
import type { AuthorProfile } from "../types";
import {
  authorSlugFromUrl,
  comparableHttpUrl,
  dateString,
  emailAddress,
  foldLatinDiacritics,
  httpUrl,
  imageUrl,
  isAuthorProfileUrl,
  isRecord,
  personName,
  socialLink,
  stripHtml,
  text,
} from "../values";

export type JsonLdResult = ExtractedData;

type Entity = Record<string, unknown>;
type IndexedEntity = {
  value: Entity;
  path: string;
  fieldPaths?: Record<string, string>;
  inLiveBlogUpdate?: boolean;
};
type PersonUrlInfo = {
  sharedUrls: string[];
  allClaimedUrls: string[];
  hasAnyUrl: boolean;
};
const MAX_ENTITIES = 20_000;
const MAX_ARRAY_ITEMS = 500;
const MAX_ARTICLE_TITLE = 300;
const MAX_BIO = 2000;
const MAX_ROLE = 200;
const REFERENCE_STRING = /^(?:#\S*|\/\S*|\.\/\S*|\.\.\/\S*|_:\S+|[a-z][a-z0-9+.-]*:\S*)$/i;
const BYLINE_PREFIX_STRING = /^(?:written\s+by|by)\s*:/i;
const SCALAR_PROFILE_FIELDS = [
  "name",
  "givenName",
  "familyName",
  "id",
  "slug",
  "designation",
  "bio",
  "avatarUrl",
  "email",
] as const;

const ARTICLE_TYPES = new Set([
  "Article",
  "NewsArticle",
  "BlogPosting",
  "Report",
  "ScholarlyArticle",
  "TechArticle",
  "AnalysisNewsArticle",
  "AdvertiserContentArticle",
  "ReportageNewsArticle",
  "OpinionNewsArticle",
  "LiveBlogPosting",
  "ReviewNewsArticle",
  "BackgroundNewsArticle",
  "AskPublicNewsArticle",
  "SocialMediaPosting",
  "SatiricalArticle",
  "MedicalScholarlyArticle",
]);

function cleanJsonLdText(raw: string): string {
  let cleaned = raw.replace(/^\uFEFF+/, "").trim();
  for (;;) {
    const prev = cleaned;
    if (cleaned.length >= 7 && cleaned.startsWith("<!--") && cleaned.endsWith("-->")) {
      // Legacy pages close the wrapper as `//-->` so script-aware parsers skip the arrow.
      cleaned = cleaned
        .slice(4, -3)
        .replace(/\/\/\s*$/, "")
        .trim();
    } else if (cleaned.length >= 12 && cleaned.startsWith("<![CDATA[") && cleaned.endsWith("]]>")) {
      cleaned = cleaned.slice(9, -3).trim();
    } else if (/^\/\*\s*<!\[CDATA\[\s*\*\//.test(cleaned) && /\/\*\s*\]\]>\s*\*\/$/.test(cleaned)) {
      cleaned = cleaned
        .replace(/^\/\*\s*<!\[CDATA\[\s*\*\//, "")
        .replace(/\/\*\s*\]\]>\s*\*\/$/, "")
        .trim();
    }
    if (cleaned === prev) break;
  }
  return cleaned;
}

type WalkEntry = { value: unknown; path: string; depth: number; inLiveBlogUpdate: boolean };

export function extractJsonLd(context: PageContext): JsonLdResult {
  const result = emptyExtraction();
  const entities: IndexedEntity[] = [];
  const references = new Map<string, IndexedEntity[]>();
  const roleBearingObjects: IndexedEntity[] = [];
  const liveBlogContainers: IndexedEntity[] = [];
  const itemListContainers: IndexedEntity[] = [];
  const rootPaths = new Set<string>();
  let nodeCount = 0;

  for (const script of context.scripts) {
    if (script.type !== "application/ld+json") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanJsonLdText(script.text)) as unknown;
    } catch {
      context.issues.push({ sourcePath: script.path, message: "Malformed JSON-LD" });
      continue;
    }
    rootPaths.add(script.path);
    // A top-level array (or the usual @graph wrapper) holds the page's root
    // entities; without this they are never treated as current-page evidence.
    if (Array.isArray(parsed)) {
      parsed.slice(0, MAX_ARRAY_ITEMS).forEach((_, index) => rootPaths.add(`${script.path}[${index}]`));
    } else if (isRecord(parsed) && Array.isArray(parsed["@graph"])) {
      parsed["@graph"]
        .slice(0, MAX_ARRAY_ITEMS)
        .forEach((_, index) => rootPaths.add(`${script.path}.@graph[${index}]`));
    }
    const stack: WalkEntry[] = [{ value: parsed, path: script.path, depth: 0, inLiveBlogUpdate: false }];
    while (stack.length) {
      const current = stack.pop()!;
      if (++nodeCount > context.limits.maxDecodeNodes || entities.length >= MAX_ENTITIES) {
        context.issues.push({ sourcePath: current.path, message: "JSON-LD traversal limit reached" });
        stack.length = 0;
        break;
      }
      if (current.depth > context.limits.maxDecodeDepth) {
        context.issues.push({ sourcePath: current.path, message: "JSON-LD depth limit reached" });
        continue;
      }
      if (Array.isArray(current.value)) {
        const length = Math.min(current.value.length, MAX_ARRAY_ITEMS);
        if (length < current.value.length)
          context.issues.push({ sourcePath: current.path, message: "JSON-LD array limit reached" });
        for (let i = length - 1; i >= 0; i--)
          stack.push({
            value: current.value[i],
            path: `${current.path}[${i}]`,
            depth: current.depth + 1,
            inLiveBlogUpdate: current.inLiveBlogUpdate,
          });
        continue;
      }
      if (!isRecord(current.value)) continue;
      const obj = current.value;
      const entry: IndexedEntity = {
        value: obj,
        path: current.path,
        ...(current.inLiveBlogUpdate ? { inLiveBlogUpdate: true } : {}),
      };
      if (typeof obj["@id"] === "string") {
        const id = resolveId(obj["@id"], context, script.path);
        if (id) {
          const group = references.get(id) ?? [];
          group.push(entry);
          references.set(id, group);
        }
      }
      if (isEntity(obj)) entities.push(entry);
      if (obj.author !== undefined || obj.reviewedBy !== undefined || obj.editor !== undefined) {
        roleBearingObjects.push(entry);
      }
      if (obj.liveBlogUpdate !== undefined) liveBlogContainers.push(entry);
      if (obj.itemListElement !== undefined) itemListContainers.push(entry);
      const keys = Object.keys(obj);
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i]!;
        if (key === "@context") continue;
        stack.push({
          value: obj[key],
          path: `${current.path}.${key}`,
          depth: current.depth + 1,
          inLiveBlogUpdate: current.inLiveBlogUpdate || key === "liveBlogUpdate",
        });
      }
    }
  }

  const isSubstantive = (entity: Entity): boolean =>
    Object.keys(entity).some((key) => key !== "@id" && key !== "@type" && key !== "@context");
  const resolvedReferencesCache = new Map<string, IndexedEntity[]>();
  const resolveReferences = (id: string, local?: IndexedEntity): IndexedEntity[] => {
    if (!local) {
      const cached = resolvedReferencesCache.get(id);
      if (cached) return cached;
    }
    const output: IndexedEntity[] = [];
    const queue = [id];
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();
    let visits = 0;
    while (queue.length && visits++ < 1000) {
      const currentId = queue.shift()!;
      if (seenIds.has(currentId)) continue;
      seenIds.add(currentId);
      const entries = [...(references.get(currentId) ?? [])];
      if (local && currentId === id && !entries.some((entry) => entry.path === local.path)) entries.push(local);
      for (const entry of entries) {
        const nextId = text(entry.value["@id"]);
        const normalizedNextId = nextId ? resolveId(nextId, context, scriptPathOf(entry.path)) : undefined;
        if (normalizedNextId && normalizedNextId !== currentId) queue.push(normalizedNextId);
        if (isSubstantive(entry.value) && !seenPaths.has(entry.path)) {
          seenPaths.add(entry.path);
          output.push(entry);
        }
      }
    }
    if (queue.length)
      context.issues.push({ sourcePath: local?.path ?? "JSON-LD", message: "Reference traversal limit reached" });
    else if (!local) resolvedReferencesCache.set(id, output);
    return output;
  };
  const getLinked = (value: unknown, relationshipPath: string): IndexedEntity[] => {
    const output: IndexedEntity[] = [];
    const queue: Array<{ value: unknown; path: string }> = [{ value, path: relationshipPath }];
    let visits = 0;
    while (queue.length && visits++ < 1000) {
      const current = queue.shift()!;
      if (Array.isArray(current.value)) {
        current.value
          .slice(0, MAX_ARRAY_ITEMS)
          .forEach((item, index) => queue.push({ value: item, path: `${current.path}[${index}]` }));
      } else {
        const object = isRecord(current.value) ? current.value : undefined;
        const trimmedString = typeof current.value === "string" ? current.value.trim() : undefined;
        const isReferenceString =
          trimmedString !== undefined &&
          !BYLINE_PREFIX_STRING.test(trimmedString) &&
          REFERENCE_STRING.test(trimmedString);
        const rawId = object ? text(object["@id"]) : isReferenceString ? trimmedString : undefined;
        const id = rawId ? resolveId(rawId, context, scriptPathOf(current.path)) : undefined;
        if (id) {
          output.push(...resolveReferences(id, object ? { value: object, path: current.path } : undefined));
        } else if (object && (isEntity(object) || isSubstantive(object))) {
          output.push({ value: object, path: current.path });
        } else if (trimmedString && !isReferenceString) {
          const name = text(current.value);
          if (name) output.push({ value: { name }, path: current.path, fieldPaths: { name: current.path } });
        }
      }
    }
    if (queue.length)
      context.issues.push({ sourcePath: relationshipPath, message: "Relationship traversal limit reached" });
    return output;
  };

  const isRelatedPerson = (entry: IndexedEntity): boolean => {
    const types = schemaTypes(entry.value["@type"]);
    if (types.has("Person") || types.has("Author")) return true;
    if (types.size > 0) return false;
    const rawId = text(entry.value["@id"]);
    const resolvedId = rawId ? resolveId(rawId, context, scriptPathOf(entry.path)) : undefined;
    if (resolvedId) {
      let sawAnyType = false;
      for (const frag of references.get(resolvedId) ?? []) {
        const fragTypes = schemaTypes(frag.value["@type"]);
        if (fragTypes.has("Person") || fragTypes.has("Author")) return true;
        if (fragTypes.size > 0) sawAnyType = true;
      }
      if (sawAnyType) return false;
    }
    return isSubstantive(entry.value);
  };

  const subordinateLiveBlogPaths = new Set<string>();
  const subordinateUpdateEntries: IndexedEntity[] = [];
  const directUpdatePrefixes: string[] = [];
  for (const entry of entities) {
    if (entry.inLiveBlogUpdate) {
      subordinateLiveBlogPaths.add(entry.path);
      subordinateUpdateEntries.push(entry);
    }
  }
  for (const item of roleBearingObjects) {
    if (item.inLiveBlogUpdate) {
      subordinateLiveBlogPaths.add(item.path);
      subordinateUpdateEntries.push(item);
    }
  }
  for (const container of liveBlogContainers) {
    const rawUpdates = Array.isArray(container.value.liveBlogUpdate)
      ? container.value.liveBlogUpdate.slice(0, MAX_ARRAY_ITEMS)
      : [container.value.liveBlogUpdate];
    for (const rawUpdate of rawUpdates) {
      const rawUpdateId = isRecord(rawUpdate)
        ? text(rawUpdate["@id"])
        : typeof rawUpdate === "string"
          ? rawUpdate.trim()
          : undefined;
      const updateId = rawUpdateId ? resolveId(rawUpdateId, context, scriptPathOf(container.path)) : undefined;
      if (!updateId) continue;
      for (const rawFrag of references.get(updateId) ?? []) {
        if (rawFrag.path !== container.path) {
          subordinateLiveBlogPaths.add(rawFrag.path);
          directUpdatePrefixes.push(`${rawFrag.path}.`, `${rawFrag.path}[`);
        }
      }
    }
    for (const linked of getLinked(container.value.liveBlogUpdate, `${container.path}.liveBlogUpdate`)) {
      if (linked.path === container.path) continue;
      subordinateLiveBlogPaths.add(linked.path);
      subordinateUpdateEntries.push(linked);
      directUpdatePrefixes.push(`${linked.path}.`, `${linked.path}[`);
      const rawLinkedId = text(linked.value["@id"]);
      const linkedId = rawLinkedId ? resolveId(rawLinkedId, context, scriptPathOf(linked.path)) : undefined;
      if (linkedId) {
        for (const rawFrag of references.get(linkedId) ?? []) {
          if (rawFrag.path !== container.path) subordinateLiveBlogPaths.add(rawFrag.path);
        }
      }
    }
  }
  if (directUpdatePrefixes.length > 0) {
    const seenSubordinateUpdatePaths = new Set(subordinateUpdateEntries.map((item) => item.path));
    const markDescendant = (item: IndexedEntity) => {
      if (!directUpdatePrefixes.some((prefix) => item.path.startsWith(prefix))) return;
      subordinateLiveBlogPaths.add(item.path);
      if (!seenSubordinateUpdatePaths.has(item.path)) {
        seenSubordinateUpdatePaths.add(item.path);
        subordinateUpdateEntries.push(item);
      }
    };
    for (const entry of entities) markDescendant(entry);
    for (const item of roleBearingObjects) markDescendant(item);
    for (const group of references.values()) {
      for (const fragment of group) markDescendant(fragment);
    }
  }

  const primaryPersonKeys = new Set<string>();
  const primaryPersonScopes = new Map<string, ValueEvidence["scope"]>();
  const primaryPersonGroups = new Map<string, string[]>();
  const articleGroupIds = new Set<string>();
  for (const [id, group] of references) {
    if (
      group.some(
        (fragment) =>
          !subordinateLiveBlogPaths.has(fragment.path) && isArticleType(schemaTypes(fragment.value["@type"])),
      )
    ) {
      articleGroupIds.add(id);
    }
  }
  const breadcrumbGroupIds = new Set<string>();
  for (const [id, group] of references) {
    if (group.some((frag) => schemaTypes(frag.value["@type"]).has("BreadcrumbList"))) {
      breadcrumbGroupIds.add(id);
    }
  }
  const breadcrumbItemListExactPaths = new Set<string>();
  const breadcrumbItemListPrefixes: string[] = [];
  const itemListExactPaths = new Set<string>();
  const itemListPrefixes: string[] = [];
  const listedItemPersonKeys = new Set<string>();
  const markItemListSubtree = (path: string) => {
    if (itemListExactPaths.has(path)) return;
    itemListExactPaths.add(path);
    itemListPrefixes.push(`${path}.`, `${path}[`);
  };
  const groupMatchesCurrentPageUrl = (entry: IndexedEntity, resolvedId?: string): boolean => {
    const rawFrags = resolvedId ? (references.get(resolvedId) ?? [entry]) : [entry];
    let hasExplicitUrl = false;
    let hasUnparsedExplicitUrl = false;
    const explicitUrls: string[] = [];
    const fragmentlessIdUrls: string[] = [];
    for (const frag of rawFrags) {
      if (hasExplicitUrlValue(frag.value.url)) {
        hasExplicitUrl = true;
        const fragUrl = httpUrl(frag.value.url, context.baseUrl);
        if (fragUrl) explicitUrls.push(fragUrl);
        else hasUnparsedExplicitUrl = true;
      }
      const fragIdUrl = httpIdUrl(frag.value["@id"], context.baseUrl);
      if (fragIdUrl && !hasUrlFragment(fragIdUrl)) fragmentlessIdUrls.push(fragIdUrl);
    }
    if (hasExplicitUrl) {
      return (
        !hasUnparsedExplicitUrl && explicitUrls.length > 0 && explicitUrls.every((url) => isPageScopeUrl(url, context))
      );
    }
    if (fragmentlessIdUrls.length > 0) return fragmentlessIdUrls.every((url) => isPageScopeUrl(url, context));
    return false;
  };
  for (const container of itemListContainers) {
    if (subordinateLiveBlogPaths.has(container.path)) continue;
    const cTypes = schemaTypes(container.value["@type"]);
    const rawCId = text(container.value["@id"]);
    const resolvedCId = rawCId ? resolveId(rawCId, context, scriptPathOf(container.path)) : undefined;
    const isBreadcrumb =
      cTypes.has("BreadcrumbList") || (resolvedCId !== undefined && breadcrumbGroupIds.has(resolvedCId));
    const listPath = `${container.path}.itemListElement`;
    if (isBreadcrumb) {
      breadcrumbItemListExactPaths.add(listPath);
      breadcrumbItemListPrefixes.push(`${listPath}.`, `${listPath}[`);
      continue;
    }
    const seenListedPaths = new Set<string>();
    const listedQueue: IndexedEntity[] = [];
    const enqueueListedTarget = (target: IndexedEntity) => {
      if (
        target.path === container.path ||
        subordinateLiveBlogPaths.has(target.path) ||
        seenListedPaths.has(target.path)
      ) {
        return;
      }
      const rawTId = text(target.value["@id"]);
      const resolvedTId = rawTId ? resolveId(rawTId, context, scriptPathOf(target.path)) : undefined;
      const targetGroup = resolvedTId ? (references.get(resolvedTId) ?? [target]) : [target];
      const isListItemGroup = targetGroup.some((frag) => schemaTypes(frag.value["@type"]).has("ListItem"));
      if (!isListItemGroup && !isRelatedPerson(target) && groupMatchesCurrentPageUrl(target, resolvedTId)) {
        return;
      }
      seenListedPaths.add(target.path);
      listedQueue.push(target);
    };
    markItemListSubtree(listPath);
    for (const element of getLinked(container.value.itemListElement, listPath)) {
      enqueueListedTarget(element);
    }
    let listedVisits = 0;
    while (listedQueue.length && listedVisits++ < 1000) {
      const target = listedQueue.shift()!;
      markItemListSubtree(target.path);
      if (isRelatedPerson(target)) {
        listedItemPersonKeys.add(entityKey(target.value, target.path, context));
      }
      if (target.value.item !== undefined) {
        for (const linkedItem of getLinked(target.value.item, `${target.path}.item`)) {
          enqueueListedTarget(linkedItem);
        }
      }
      if (target.value.mainEntity !== undefined) {
        for (const main of getLinked(target.value.mainEntity, `${target.path}.mainEntity`)) {
          enqueueListedTarget(main);
        }
      }
    }
  }
  const longestPathMatch = (path: string, exact: Set<string>, prefixes: string[]): number => {
    let best = exact.has(path) ? path.length : 0;
    for (const prefix of prefixes) {
      if (path.startsWith(prefix) && prefix.length > best) best = prefix.length;
    }
    return best;
  };
  const isInNonBreadcrumbItemList = (frag: IndexedEntity): boolean => {
    if (itemListExactPaths.size === 0 && itemListPrefixes.length === 0) return false;
    const itemListLen = longestPathMatch(frag.path, itemListExactPaths, itemListPrefixes);
    if (itemListLen === 0) return false;
    return itemListLen > longestPathMatch(frag.path, breadcrumbItemListExactPaths, breadcrumbItemListPrefixes);
  };
  const isListedGroup = (entry: IndexedEntity, resolvedId?: string): boolean => {
    const rawFrags = resolvedId ? (references.get(resolvedId) ?? [entry]) : [entry];
    return rawFrags.some(isInNonBreadcrumbItemList);
  };
  const isListedWithoutCurrentUrl = (entry: IndexedEntity, resolvedId?: string): boolean =>
    isListedGroup(entry, resolvedId) && !groupMatchesCurrentPageUrl(entry, resolvedId);
  const hasProfilePage = entities.some((item) => {
    if (subordinateLiveBlogPaths.has(item.path) || !schemaTypes(item.value["@type"]).has("ProfilePage")) return false;
    const rawId = text(item.value["@id"]);
    const resolvedId = rawId ? resolveId(rawId, context, scriptPathOf(item.path)) : undefined;
    return !isListedWithoutCurrentUrl(item, resolvedId);
  });
  const rootArticleKeys = new Set<string>();
  for (const item of entities) {
    if (subordinateLiveBlogPaths.has(item.path) || !rootPaths.has(item.path)) continue;
    const rawId = text(item.value["@id"]);
    const resolvedId = rawId ? resolveId(rawId, context, scriptPathOf(item.path)) : undefined;
    if (isListedWithoutCurrentUrl(item, resolvedId)) continue;
    if (isArticleType(schemaTypes(item.value["@type"])) || (resolvedId && articleGroupIds.has(resolvedId))) {
      rootArticleKeys.add(entityKey(item.value, item.path, context));
    }
  }
  for (const id of articleGroupIds) {
    const group = references.get(id) ?? [];
    if (group.length > 0 && isListedWithoutCurrentUrl(group[0]!, id)) continue;
    if (group.some((frag) => !subordinateLiveBlogPaths.has(frag.path) && rootPaths.has(frag.path))) {
      rootArticleKeys.add(id);
    }
  }
  const personEntries = entities.filter((item) => {
    const types = schemaTypes(item.value["@type"]);
    return types.has("Person") || types.has("Author");
  });
  const personIdentityKeys = new Set(personEntries.map((item) => entityKey(item.value, item.path, context)));
  const personUrlInfoCache = new Map<string, PersonUrlInfo>();
  const personUrlInfoFor = (entity: Entity, path: string, allowPageUrl = false): PersonUrlInfo => {
    const rawId = text(entity["@id"]);
    const id = rawId ? resolveId(rawId, context, scriptPathOf(path)) : undefined;
    if (!id) return { sharedUrls: [], allClaimedUrls: [], hasAnyUrl: false };
    const cacheKey = `${id}\0${allowPageUrl ? 1 : 0}`;
    const cached = personUrlInfoCache.get(cacheKey);
    if (cached) return cached;
    const urls = new Map<string, string>();
    const allUrls = new Map<string, string>();
    let hasAnyUrl = false;
    for (const ref of references.get(id) ?? []) {
      if (!isRelatedPerson(ref)) continue;
      const url = httpUrl(ref.value.url, context.baseUrl);
      if (!url) continue;
      hasAnyUrl = true;
      if (isProfileCandidateUrl(url, context, allowPageUrl)) {
        const key = normalizedPageScopeUrl(url) ?? comparableHttpUrl(url) ?? url;
        const existing = urls.get(key);
        const existingIsClean = !!existing && comparableHttpUrl(existing) === key;
        const urlIsClean = comparableHttpUrl(url) === key;
        if (
          !existing ||
          (hasUrlFragment(existing) &&
            (!hasUrlFragment(url) ||
              (!existingIsClean && urlIsClean) ||
              (existingIsClean === urlIsClean && url < existing))) ||
          (!hasUrlFragment(existing) && !hasUrlFragment(url) && !existingIsClean && urlIsClean)
        ) {
          urls.set(key, url);
        }
        const hashIndex = url.indexOf("#");
        const fragment = hashIndex >= 0 ? url.slice(hashIndex + 1) : "";
        const exactKey = fragment ? `${key}#${fragment}` : key;
        if (!allUrls.has(exactKey)) allUrls.set(exactKey, url);
      }
    }
    const info: PersonUrlInfo = { sharedUrls: [...urls.values()], allClaimedUrls: [...allUrls.values()], hasAnyUrl };
    personUrlInfoCache.set(cacheKey, info);
    return info;
  };
  const publisherMatchingArticlePaths = new Set<string>();
  const publisherMatchingPersonKeys = new Set<string>();
  const subordinateUpdatePersonKeys = new Set<string>();
  for (const updateEntry of subordinateUpdateEntries) {
    for (const roleField of ["author", "reviewedBy", "editor"] as const) {
      if (updateEntry.value[roleField] !== undefined) {
        for (const linked of getLinked(updateEntry.value[roleField], `${updateEntry.path}.${roleField}`)) {
          if (isRelatedPerson(linked)) {
            subordinateUpdatePersonKeys.add(entityKey(linked.value, linked.path, context));
          }
        }
      }
    }
  }
  const nonAuthorRolePersonKeys = new Set<string>();
  const listedArticleAuthorKeys = new Set<string>();
  const listedArticleRolePersonKeys = new Set<string>();
  const profileRootPaths = new Set<string>(rootPaths);
  const webPageMainEntityKeys = new Set<string>();
  const seenWebPageIds = new Set<string>();
  const seenProfilePageIds = new Set<string>();
  const seenPublisherArticleIds = new Set<string>();
  const seenArticleIds = new Set<string>();
  const reportedPublisherMatchKeys = new Set<string>();
  const normalizeLabel = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const entityGroupInfo = (linked: IndexedEntity) => {
    const rawId = text(linked.value["@id"]);
    const resolvedId = rawId ? resolveId(rawId, context, scriptPathOf(linked.path)) : undefined;
    const rawFragments = resolvedId ? (references.get(resolvedId) ?? [linked]) : [linked];
    const typesSet = new Set<string>();
    const orgNames: string[] = [];
    const personNames: Array<{ normalized: string; sourcePath: string }> = [];
    const pairPersonNames: Array<{ normalized: string; sourcePath: string }> = [];
    const singlePartPersonNames: Array<{ normalized: string; sourcePath: string }> = [];
    let firstGiven: { value: string; sourcePath: string } | undefined;
    let firstFamily: { value: string; sourcePath: string } | undefined;
    for (const frag of rawFragments) {
      const fragTypes = schemaTypes(frag.value["@type"]);
      for (const t of fragTypes) typesSet.add(t);
      if (fragTypes.size === 0 || fragTypes.has("Organization") || fragTypes.has("NewsMediaOrganization")) {
        const rawOrgName = stripHtml(frag.value.name);
        if (rawOrgName) orgNames.push(normalizeLabel(rawOrgName));
      }
      if (!isRelatedPerson(frag)) continue;
      const directPersonName = personName(frag.value.name);
      if (directPersonName) {
        personNames.push({
          normalized: normalizeLabel(directPersonName),
          sourcePath: frag.fieldPaths?.name ?? `${frag.path}.name`,
        });
      }
      const given = stripHtml(frag.value.givenName);
      const family = stripHtml(frag.value.familyName);
      if (!directPersonName && (given || family)) {
        const fragFull = personName([given, family].filter(Boolean).join(" "));
        if (fragFull) {
          const entryName = {
            normalized: normalizeLabel(fragFull),
            sourcePath: given
              ? (frag.fieldPaths?.givenName ?? `${frag.path}.givenName`)
              : (frag.fieldPaths?.familyName ?? `${frag.path}.familyName`),
          };
          if (given && family) {
            pairPersonNames.push(entryName);
          } else {
            singlePartPersonNames.push(entryName);
            if (given && !firstGiven) {
              firstGiven = { value: fragFull, sourcePath: frag.fieldPaths?.givenName ?? `${frag.path}.givenName` };
            } else if (family && !firstFamily) {
              firstFamily = { value: fragFull, sourcePath: frag.fieldPaths?.familyName ?? `${frag.path}.familyName` };
            }
          }
        }
      }
    }
    if (personNames.length === 0) {
      personNames.push(...pairPersonNames);
      const combined =
        firstGiven && firstFamily && normalizeLabel(firstGiven.value) !== normalizeLabel(firstFamily.value)
          ? personName(`${firstGiven.value} ${firstFamily.value}`)
          : undefined;
      if (combined) {
        personNames.push({
          normalized: normalizeLabel(combined),
          sourcePath: firstGiven!.sourcePath,
        });
      } else if (pairPersonNames.length === 0) {
        personNames.push(...singlePartPersonNames);
      }
    }
    return { key: entityKey(linked.value, linked.path, context), types: typesSet, orgNames, personNames };
  };
  const articleFragmentsFor = (entry: IndexedEntity, resolvedId?: string): IndexedEntity[] =>
    resolvedId
      ? (references.get(resolvedId) ?? [entry]).filter((frag) => !subordinateLiveBlogPaths.has(frag.path))
      : [entry];
  if (isAuthorProfileUrl(context.pageUrl)) {
    for (const entry of entities) {
      const entity = entry.value;
      const types = schemaTypes(entity["@type"]);
      if (!isArticleType(types) || subordinateLiveBlogPaths.has(entry.path)) continue;
      const rawEntryId = text(entity["@id"]);
      const resolvedEntryId = rawEntryId ? resolveId(rawEntryId, context, scriptPathOf(entry.path)) : undefined;
      if (resolvedEntryId && seenPublisherArticleIds.has(resolvedEntryId)) continue;
      if (resolvedEntryId) seenPublisherArticleIds.add(resolvedEntryId);
      const articleFragments = articleFragmentsFor(entry, resolvedEntryId);
      const publisherOrgNames = new Set<string>();
      const authors: IndexedEntity[] = [];
      for (const fragment of articleFragments) {
        for (const publisher of getLinked(fragment.value.publisher, `${fragment.path}.publisher`)) {
          const info = entityGroupInfo(publisher);
          if (!info.types.has("Organization") && !info.types.has("NewsMediaOrganization")) continue;
          for (const name of info.orgNames) publisherOrgNames.add(name);
        }
        authors.push(...getLinked(fragment.value.author, `${fragment.path}.author`));
      }
      if (publisherOrgNames.size === 0) continue;
      const checkedAuthorKeys = new Set<string>();
      for (const author of authors) {
        const info = entityGroupInfo(author);
        if (checkedAuthorKeys.has(info.key)) continue;
        checkedAuthorKeys.add(info.key);
        if (info.types.size > 0 && !info.types.has("Person") && !info.types.has("Author")) continue;
        const matched = info.personNames.find((item) => publisherOrgNames.has(item.normalized));
        if (matched) {
          for (const fragment of articleFragments) publisherMatchingArticlePaths.add(fragment.path);
          publisherMatchingPersonKeys.add(info.key);
          if (!reportedPublisherMatchKeys.has(info.key)) {
            reportedPublisherMatchKeys.add(info.key);
            context.issues.push({
              sourcePath: matched.sourcePath,
              message: "JSON-LD person matches publisher on an author profile; not accepted as the page author",
            });
          }
        }
      }
    }
  }
  const articleMatchesPublisher = (entryPath: string, fragments: IndexedEntity[]): boolean => {
    if (publisherMatchingArticlePaths.has(entryPath)) return true;
    if (publisherMatchingPersonKeys.size === 0) return false;
    for (const fragment of fragments) {
      for (const linked of getLinked(fragment.value.author, `${fragment.path}.author`)) {
        if (isRelatedPerson(linked) && publisherMatchingPersonKeys.has(entityKey(linked.value, linked.path, context))) {
          return true;
        }
      }
    }
    return false;
  };
  for (const item of roleBearingObjects) {
    if (subordinateLiveBlogPaths.has(item.path)) continue;
    const types = schemaTypes(item.value["@type"]);
    const rawItemId = text(item.value["@id"]);
    const resolvedItemId = rawItemId ? resolveId(rawItemId, context, scriptPathOf(item.path)) : undefined;
    if (isArticleType(types) || (resolvedItemId && articleGroupIds.has(resolvedItemId))) continue;
    const itemFragments = resolvedItemId ? (references.get(resolvedItemId) ?? [item]) : [item];
    let hasExplicitDirectUrl = false;
    let hasUnparsedDirectUrl = false;
    const directItemUrls: string[] = [];
    let hasUnparsedFallbackUrl = false;
    const fallbackItemUrls: string[] = [];
    let hasUnparsedItemId = false;
    const itemIdUrls: string[] = [];
    for (const frag of itemFragments) {
      if (hasExplicitUrlValue(frag.value.url)) {
        hasExplicitDirectUrl = true;
        const fragUrl = httpUrl(frag.value.url, context.baseUrl);
        if (fragUrl) directItemUrls.push(fragUrl);
        else hasUnparsedDirectUrl = true;
      }
      const resolvedMain = resolveMainEntityOfPageUrls(
        frag.value.mainEntityOfPage,
        frag.path,
        context,
        resolveReferences,
      );
      if (resolvedMain.hasUnparsed) hasUnparsedFallbackUrl = true;
      for (const mainUrl of resolvedMain.urls) fallbackItemUrls.push(mainUrl);
      if (hasUnparsedIdValue(frag.value["@id"], context.baseUrl)) {
        hasUnparsedItemId = true;
      }
      const fragIdUrl = httpIdUrl(frag.value["@id"], context.baseUrl);
      if (fragIdUrl) itemIdUrls.push(fragIdUrl);
    }
    const hasFragmentlessPageId =
      !hasUnparsedItemId && itemIdUrls.some((url) => !hasUrlFragment(url) && isPageScopeUrl(url, context));
    const inItemList = itemFragments.some(isInNonBreadcrumbItemList);
    const isExternalRoleContainer = hasExplicitDirectUrl
      ? hasUnparsedDirectUrl ||
        directItemUrls.length === 0 ||
        !directItemUrls.every((url) => isPageScopeUrl(url, context))
      : fallbackItemUrls.length > 0 || hasUnparsedFallbackUrl
        ? hasUnparsedFallbackUrl ||
          fallbackItemUrls.length === 0 ||
          !fallbackItemUrls.every((url) => isPageScopeUrl(url, context))
        : hasFragmentlessPageId
          ? false
          : inItemList ||
            hasUnparsedItemId ||
            (itemIdUrls.length > 0 && !itemIdUrls.every((url) => isPageScopeUrl(url, context)));
    const targetRoleSet = isExternalRoleContainer ? listedArticleRolePersonKeys : nonAuthorRolePersonKeys;
    for (const roleField of ["reviewedBy", "editor"] as const) {
      if (item.value[roleField] !== undefined) {
        for (const linked of getLinked(item.value[roleField], `${item.path}.${roleField}`)) {
          if (isRelatedPerson(linked)) {
            targetRoleSet.add(entityKey(linked.value, linked.path, context));
          }
        }
      }
    }
    if (isExternalRoleContainer && item.value.author !== undefined) {
      for (const linked of getLinked(item.value.author, `${item.path}.author`)) {
        if (isRelatedPerson(linked)) {
          listedArticleAuthorKeys.add(entityKey(linked.value, linked.path, context));
        }
      }
    }
  }
  let hasCurrentArticle = false;
  for (const entry of entities) {
    const entity = entry.value;
    const types = schemaTypes(entity["@type"]);
    const rawEntryId = text(entity["@id"]);
    const resolvedEntryId = rawEntryId ? resolveId(rawEntryId, context, scriptPathOf(entry.path)) : undefined;
    if (isProfileWebPageType(types) && !subordinateLiveBlogPaths.has(entry.path)) {
      const resolvedWebPageId = resolvedEntryId;
      if (!resolvedWebPageId || !seenWebPageIds.has(resolvedWebPageId)) {
        const rawWebPageFragments = resolvedWebPageId ? (references.get(resolvedWebPageId) ?? [entry]) : [entry];
        const hasRootWebPageFragment =
          !isListedWithoutCurrentUrl(entry, resolvedWebPageId) &&
          rawWebPageFragments.some(
            (fragment) => rootPaths.has(fragment.path) && !subordinateLiveBlogPaths.has(fragment.path),
          );
        if (hasRootWebPageFragment) {
          if (resolvedWebPageId) seenWebPageIds.add(resolvedWebPageId);
          const webPageFragments = resolvedWebPageId ? resolveReferences(resolvedWebPageId) : [entry];
          const hasDisqualifiedWebPageType = rawWebPageFragments.some((fragment) => {
            const fragTypes = schemaTypes(fragment.value["@type"]);
            return (
              fragTypes.has("ProfilePage") || fragTypes.has("CollectionPage") || fragTypes.has("SearchResultsPage")
            );
          });
          if (!hasDisqualifiedWebPageType) {
            let hasExplicitWebPageUrl = false;
            let hasUnparsedWebPageUrl = false;
            let hasUnparsedWebPageId = false;
            const explicitWebPageUrls: string[] = [];
            const webPageIdUrls: string[] = [];
            for (const fragment of rawWebPageFragments) {
              if (hasExplicitUrlValue(fragment.value.url)) {
                hasExplicitWebPageUrl = true;
                const fragUrl = httpUrl(fragment.value.url, context.baseUrl);
                if (fragUrl) explicitWebPageUrls.push(fragUrl);
                else hasUnparsedWebPageUrl = true;
              }
              if (hasUnparsedIdValue(fragment.value["@id"], context.baseUrl)) {
                hasUnparsedWebPageId = true;
              }
              const fragIdUrl = httpIdUrl(fragment.value["@id"], context.baseUrl);
              if (fragIdUrl) webPageIdUrls.push(fragIdUrl);
            }
            const currentWebPage = hasExplicitWebPageUrl
              ? !hasUnparsedWebPageUrl &&
                explicitWebPageUrls.length > 0 &&
                explicitWebPageUrls.every((url) => isPageScopeUrl(url, context))
              : hasUnparsedWebPageId
                ? false
                : webPageIdUrls.length > 0
                  ? webPageIdUrls.every((url) => isPageScopeUrl(url, context))
                  : true;
            if (currentWebPage) {
              for (const fragment of webPageFragments) {
                if (!rootPaths.has(fragment.path) || subordinateLiveBlogPaths.has(fragment.path)) continue;
                for (const linked of getLinked(fragment.value.mainEntity, `${fragment.path}.mainEntity`)) {
                  if (isRelatedPerson(linked)) {
                    profileRootPaths.add(linked.path);
                    webPageMainEntityKeys.add(entityKey(linked.value, linked.path, context));
                  }
                }
              }
            }
          }
        }
      }
    }
    if (subordinateLiveBlogPaths.has(entry.path)) {
      if (types.has("Person") || types.has("Author")) {
        subordinateUpdatePersonKeys.add(entityKey(entity, entry.path, context));
      }
    }
    if (
      types.has("ProfilePage") &&
      !subordinateLiveBlogPaths.has(entry.path) &&
      !isListedWithoutCurrentUrl(entry, resolvedEntryId)
    ) {
      const resolvedProfilePageId = resolvedEntryId;
      if (!resolvedProfilePageId || !seenProfilePageIds.has(resolvedProfilePageId)) {
        if (resolvedProfilePageId) seenProfilePageIds.add(resolvedProfilePageId);
        const profilePageFragments = resolvedProfilePageId ? resolveReferences(resolvedProfilePageId) : [entry];
        for (const fragment of profilePageFragments) {
          if (subordinateLiveBlogPaths.has(fragment.path)) continue;
          for (const linked of getLinked(fragment.value.mainEntity, `${fragment.path}.mainEntity`)) {
            if (isRelatedPerson(linked)) {
              const key = entityKey(linked.value, linked.path, context);
              if (publisherMatchingPersonKeys.has(key)) continue;
              primaryPersonKeys.add(key);
              primaryPersonScopes.set(key, "profile");
            }
          }
        }
      }
    }
    if (isArticleType(types) && !subordinateLiveBlogPaths.has(entry.path)) {
      if (!resolvedEntryId || !seenArticleIds.has(resolvedEntryId)) {
        if (resolvedEntryId) seenArticleIds.add(resolvedEntryId);
        const articleFragments = articleFragmentsFor(entry, resolvedEntryId);
        const articleKey = entityKey(entity, entry.path, context);
        const isRootArticle = rootArticleKeys.size === 1 && rootArticleKeys.has(articleKey);
        if (
          isCurrentArticle(
            entity,
            entry.path,
            context,
            isRootArticle,
            hasProfilePage,
            articleMatchesPublisher(entry.path, articleFragments),
            resolveReferences,
            articleFragments,
          )
        ) {
          hasCurrentArticle = true;
          const articleId = text(entity["@id"]);
          const groupIdentity = articleId
            ? (resolveId(articleId, context, scriptPathOf(entry.path)) ?? articleId)
            : (httpUrl(entity.url, context.baseUrl) ?? entry.path);
          const group = `json-ld:${groupIdentity}`;
          for (const fragment of articleFragments) {
            for (const linked of getLinked(fragment.value.author, `${fragment.path}.author`)) {
              if (!isRelatedPerson(linked)) continue;
              const key = entityKey(linked.value, linked.path, context);
              primaryPersonKeys.add(key);
              if (primaryPersonScopes.get(key) !== "profile") primaryPersonScopes.set(key, "byline");
              const groups = primaryPersonGroups.get(key) ?? [];
              if (!groups.includes(group)) groups.push(group);
              primaryPersonGroups.set(key, groups);
            }
            for (const roleField of ["reviewedBy", "editor"] as const) {
              if (fragment.value[roleField] !== undefined) {
                for (const linked of getLinked(fragment.value[roleField], `${fragment.path}.${roleField}`)) {
                  if (isRelatedPerson(linked)) {
                    nonAuthorRolePersonKeys.add(entityKey(linked.value, linked.path, context));
                  }
                }
              }
            }
          }
        } else {
          for (const fragment of articleFragments) {
            for (const linked of getLinked(fragment.value.author, `${fragment.path}.author`)) {
              if (isRelatedPerson(linked)) {
                listedArticleAuthorKeys.add(entityKey(linked.value, linked.path, context));
              }
            }
            for (const roleField of ["reviewedBy", "editor"] as const) {
              if (fragment.value[roleField] !== undefined) {
                for (const linked of getLinked(fragment.value[roleField], `${fragment.path}.${roleField}`)) {
                  if (isRelatedPerson(linked)) {
                    listedArticleRolePersonKeys.add(entityKey(linked.value, linked.path, context));
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const emitted = new Set<string>();
  const expandedPersonIds = new Set<string>();
  const emittedProfilePageIds = new Set<string>();
  const emittedArticleIds = new Set<string>();
  const urlLessNonHttpGroups = new Map<string, number[]>();
  const recordAuthor = (candidate: AuthorCandidate, entity: Entity, path: string) => {
    const index = result.authors.length;
    result.authors.push(candidate);
    if (candidate.identity === undefined) {
      const rawId = text(entity["@id"]);
      if (rawId && /^(?:urn:|tag:|did:|doi:|_:)/i.test(rawId.trim())) {
        const scopedId = resolveId(rawId, context, scriptPathOf(path));
        if (scopedId) {
          const indices = urlLessNonHttpGroups.get(scopedId) ?? [];
          indices.push(index);
          urlLessNonHttpGroups.set(scopedId, indices);
        }
      }
    }
  };
  for (const entry of entities) {
    const entity = entry.value;
    const types = schemaTypes(entity["@type"]);
    if (types.has("Person") || types.has("Author")) {
      const rawId = text(entity["@id"]);
      const id = rawId ? resolveId(rawId, context, scriptPathOf(entry.path)) : undefined;
      if (id) {
        if (expandedPersonIds.has(id)) continue;
        expandedPersonIds.add(id);
      }
      const fragments = id ? resolveReferences(id) : [entry];
      const hasProfileRootFragment = fragments.some(
        (fragment) => isRelatedPerson(fragment) && profileRootPaths.has(fragment.path),
      );
      const anyFragmentHasUrl = fragments.some(
        (fragment) => isRelatedPerson(fragment) && hasExplicitUrlValue(fragment.value.url),
      );
      const anyFragmentHasUnparsedUrl = fragments.some(
        (fragment) =>
          isRelatedPerson(fragment) &&
          hasExplicitUrlValue(fragment.value.url) &&
          !httpUrl(fragment.value.url, context.baseUrl),
      );
      const urlMatchesPage =
        hasProfileRootFragment &&
        !anyFragmentHasUnparsedUrl &&
        fragments.some((fragment) => isRelatedPerson(fragment) && personUrlMatchesPage(fragment.value, context));
      const anyFragmentHasIndividualUrl = fragments.some((fragment) => {
        if (!isRelatedPerson(fragment)) return false;
        const url = httpUrl(fragment.value.url, context.baseUrl);
        return !!url && isIndividualProfileUrl(url, context, true);
      });
      const anyFragmentHasNonPageIdUrl = fragments.some((fragment) => {
        if (!isRelatedPerson(fragment)) return false;
        if (hasUnparsedIdValue(fragment.value["@id"], context.baseUrl)) return true;
        const idUrl = httpIdUrl(fragment.value["@id"], context.baseUrl);
        return (
          !!idUrl &&
          !isPageScopeUrl(idUrl, context) &&
          !(hasUrlFragment(idUrl) && isSameHostSiteRootUrl(idUrl, context))
        );
      });
      const rootIdMatchesPage =
        !hasCurrentArticle &&
        !anyFragmentHasIndividualUrl &&
        !anyFragmentHasUnparsedUrl &&
        fragments.some(
          (fragment) =>
            isRelatedPerson(fragment) &&
            profileRootPaths.has(fragment.path) &&
            personIdMatchesPage(fragment.value, context),
        );
      const anyFragmentMatchesPage = !hasCurrentArticle && (urlMatchesPage || rootIdMatchesPage);
      for (const fragment of fragments) {
        if (!isRelatedPerson(fragment) || emitted.has(fragment.path)) continue;
        const key = entityKey(fragment.value, fragment.path, context);
        const isSubordinateUpdatePerson =
          (subordinateLiveBlogPaths.has(fragment.path) || subordinateUpdatePersonKeys.has(key)) &&
          !primaryPersonKeys.has(key) &&
          !webPageMainEntityKeys.has(key) &&
          !(anyFragmentMatchesPage && isAuthorProfileUrl(context.pageUrl));
        const isPublisherMatchingPerson = publisherMatchingPersonKeys.has(key) && !primaryPersonKeys.has(key);
        const isNonAuthorRolePerson =
          (nonAuthorRolePersonKeys.has(key) && !primaryPersonKeys.has(key) && !webPageMainEntityKeys.has(key)) ||
          (listedArticleRolePersonKeys.has(key) &&
            !primaryPersonKeys.has(key) &&
            !webPageMainEntityKeys.has(key) &&
            !(anyFragmentMatchesPage && isAuthorProfileUrl(context.pageUrl)));
        const isNonCurrentArticleAuthor =
          listedArticleAuthorKeys.has(key) &&
          !primaryPersonKeys.has(key) &&
          !webPageMainEntityKeys.has(key) &&
          !isAuthorProfileUrl(context.pageUrl);
        const isListedPerson =
          listedItemPersonKeys.has(key) &&
          !primaryPersonKeys.has(key) &&
          !webPageMainEntityKeys.has(key) &&
          !(anyFragmentMatchesPage && isAuthorProfileUrl(context.pageUrl));
        const rootProfile =
          !isSubordinateUpdatePerson &&
          !isPublisherMatchingPerson &&
          !isNonAuthorRolePerson &&
          !isNonCurrentArticleAuthor &&
          !isListedPerson &&
          !hasCurrentArticle &&
          personIdentityKeys.size === 1 &&
          profileRootPaths.has(fragment.path) &&
          (urlMatchesPage ||
            rootIdMatchesPage ||
            (!anyFragmentHasUrl &&
              (!anyFragmentHasNonPageIdUrl || webPageMainEntityKeys.has(key)) &&
              isIndividualProfileUrl(context.pageUrl, context, true)));
        const pageBound =
          !isSubordinateUpdatePerson &&
          !isPublisherMatchingPerson &&
          !isNonAuthorRolePerson &&
          !isNonCurrentArticleAuthor &&
          !isListedPerson &&
          primaryPersonKeys.size === 0 &&
          anyFragmentMatchesPage;
        const primary = primaryPersonKeys.has(key) || rootProfile || pageBound;
        const scope = primaryPersonScopes.get(key) ?? (pageBound ? "profile" : "page");
        const allowPageUrl = scope === "profile" || (primary && isAuthorProfileUrl(context.pageUrl));
        const candidate = personCandidate(
          fragment.value,
          fragment.path,
          context,
          primary,
          scope,
          fragment.fieldPaths,
          personUrlInfoFor(fragment.value, fragment.path, allowPageUrl),
        );
        if (!candidate) continue;
        const groups = primaryPersonGroups.get(key);
        if (groups?.length) candidate.authorshipGroups = [...groups];
        emitted.add(fragment.path);
        recordAuthor(candidate, fragment.value, fragment.path);
      }
      continue;
    }
    if (types.has("ProfilePage") && !subordinateLiveBlogPaths.has(entry.path)) {
      const rawProfilePageId = text(entity["@id"]);
      const resolvedProfilePageId = rawProfilePageId
        ? resolveId(rawProfilePageId, context, scriptPathOf(entry.path))
        : undefined;
      if (
        !isListedWithoutCurrentUrl(entry, resolvedProfilePageId) &&
        (!resolvedProfilePageId || !emittedProfilePageIds.has(resolvedProfilePageId))
      ) {
        if (resolvedProfilePageId) emittedProfilePageIds.add(resolvedProfilePageId);
        const profilePageFragments = resolvedProfilePageId ? resolveReferences(resolvedProfilePageId) : [entry];
        for (const fragment of profilePageFragments) {
          if (subordinateLiveBlogPaths.has(fragment.path)) continue;
          for (const linked of getLinked(fragment.value.mainEntity, `${fragment.path}.mainEntity`)) {
            if (!isRelatedPerson(linked) || emitted.has(linked.path)) continue;
            const key = entityKey(linked.value, linked.path, context);
            if (publisherMatchingPersonKeys.has(key)) continue;
            const candidate = personCandidate(
              linked.value,
              linked.path,
              context,
              true,
              "profile",
              linked.fieldPaths,
              personUrlInfoFor(linked.value, linked.path, true),
            );
            if (!candidate) continue;
            emitted.add(linked.path);
            recordAuthor(candidate, linked.value, linked.path);
          }
        }
      }
    }
    if (isArticleType(types)) {
      const isSubordinate = subordinateLiveBlogPaths.has(entry.path);
      if (isSubordinate) {
        const article = articleCandidate(entity, entry.path, context, resolveReferences, false, [entry]);
        if (article && isAuthorProfileUrl(context.pageUrl)) result.articles.push(article);
      } else {
        const rawArticleId = text(entity["@id"]);
        const resolvedArticleId = rawArticleId ? resolveId(rawArticleId, context, scriptPathOf(entry.path)) : undefined;
        if (!resolvedArticleId || !emittedArticleIds.has(resolvedArticleId)) {
          if (resolvedArticleId) emittedArticleIds.add(resolvedArticleId);
          const articleFragments = articleFragmentsFor(entry, resolvedArticleId);
          const articleKey = entityKey(entity, entry.path, context);
          const isRootArticle = rootArticleKeys.size === 1 && rootArticleKeys.has(articleKey);
          const current = isCurrentArticle(
            entity,
            entry.path,
            context,
            isRootArticle,
            hasProfilePage,
            articleMatchesPublisher(entry.path, articleFragments),
            resolveReferences,
            articleFragments,
          );
          if (current) {
            for (const fragment of articleFragments) {
              for (const linked of getLinked(fragment.value.author, `${fragment.path}.author`)) {
                if (!isRelatedPerson(linked) || emitted.has(linked.path)) continue;
                const key = entityKey(linked.value, linked.path, context);
                const scope = primaryPersonScopes.get(key) ?? "byline";
                const allowPageUrl = scope === "profile" || isAuthorProfileUrl(context.pageUrl);
                const candidate = personCandidate(
                  linked.value,
                  linked.path,
                  context,
                  true,
                  scope,
                  linked.fieldPaths,
                  personUrlInfoFor(linked.value, linked.path, allowPageUrl),
                );
                if (!candidate) continue;
                const groups = primaryPersonGroups.get(key);
                if (groups?.length) candidate.authorshipGroups = [...groups];
                emitted.add(linked.path);
                recordAuthor(candidate, linked.value, linked.path);
              }
            }
          }
          const article = articleCandidate(entity, entry.path, context, resolveReferences, current, articleFragments);
          if (article && (current || isAuthorProfileUrl(context.pageUrl))) result.articles.push(article);
          if (current) {
            for (const fragment of articleFragments) {
              for (const [key, field] of [
                ["publishedTime", "datePublished"],
                ["modifiedTime", "dateModified"],
              ] as const) {
                const date = dateString(fragment.value[field]);
                if (date)
                  result.fields.push({
                    field: `metadata.${key}`,
                    value: date,
                    evidence: {
                      source: "json-ld",
                      sourcePath: `${fragment.path}.${field}`,
                      scope: "page",
                      confidence: "high",
                    },
                  });
              }
              addRelatedPublisher(
                fragment.value.publisher,
                `${fragment.path}.publisher`,
                result,
                getLinked,
                references,
                context,
              );
            }
          }
        }
      }
    }
    if (types.has("ItemList"))
      addItemListArticles(entity.itemListElement, `${entry.path}.itemListElement`, context, result);
  }
  const articlePaths = new Set<string>();
  result.articles = result.articles.filter(({ evidence }) => {
    if (articlePaths.has(evidence.sourcePath)) return false;
    articlePaths.add(evidence.sourcePath);
    return true;
  });
  coalesceUrlLessNonHttpAuthors(result, urlLessNonHttpGroups);
  return result;
}

function normalizeAuthorName(value: string): string {
  return foldLatinDiacritics(value).replace(/\s+/g, " ").trim().toLowerCase();
}

function areCandidatesCompatible(group: AuthorCandidate[]): boolean {
  const seen: Partial<Record<(typeof SCALAR_PROFILE_FIELDS)[number], string | number>> = {};
  for (const candidate of group) {
    for (const field of SCALAR_PROFILE_FIELDS) {
      const value = candidate.profile[field];
      if (value === undefined) continue;
      const normalized = field === "name" ? normalizeAuthorName(String(value)) : value;
      const previous = seen[field];
      if (previous !== undefined && previous !== normalized) return false;
      if (previous === undefined) seen[field] = normalized;
    }
  }
  return true;
}

function hasConflictingNames(group: AuthorCandidate[]): boolean {
  let seen: string | undefined;
  for (const candidate of group) {
    if (!candidate.profile.name) continue;
    const normalized = normalizeAuthorName(candidate.profile.name);
    if (seen !== undefined && seen !== normalized) return true;
    seen = normalized;
  }
  return false;
}

function coalesceUrlLessNonHttpAuthors(result: JsonLdResult, groups: Map<string, number[]>): void {
  const removeIndices = new Set<number>();
  for (const [scopedId, indices] of groups.entries()) {
    if (indices.length < 2) continue;
    const group = indices.map((index) => result.authors[index]!);
    if (!areCandidatesCompatible(group)) {
      if (hasConflictingNames(group)) {
        for (const candidate of group) delete candidate.authorshipGroups;
      } else {
        for (const candidate of group) candidate.fragmentGroup = scopedId;
      }
      continue;
    }
    const mergedProfile: Partial<AuthorProfile> = {};
    const mergedEvidence: AuthorCandidate["evidence"] = {};
    const mergedSocials: NonNullable<AuthorProfile["socials"]> = [];
    const mergedSocialEvidence: ValueEvidence[] = [];
    const seenSocials = new Set<string>();
    const mergedGroups = new Set<string>();
    let anyPrimary = false;
    for (const candidate of group) {
      if (candidate.primary) anyPrimary = true;
      for (const field of SCALAR_PROFILE_FIELDS) {
        const value = candidate.profile[field];
        if (value !== undefined && mergedProfile[field] === undefined) {
          if (field === "id") mergedProfile.id = value as string | number;
          else mergedProfile[field] = String(value);
          if (candidate.evidence[field]) mergedEvidence[field] = candidate.evidence[field];
        }
      }
      for (const [idx, social] of (candidate.profile.socials ?? []).entries()) {
        const key = `${social.platform}\0${social.url}\0${social.handle ?? ""}\0${social.isPersonal}`;
        if (seenSocials.has(key)) continue;
        seenSocials.add(key);
        mergedSocials.push(social);
        const socialEv = candidate.socialEvidence?.[idx] ?? candidate.evidence.socials;
        if (socialEv) mergedSocialEvidence.push(socialEv);
      }
      for (const grp of candidate.authorshipGroups ?? []) mergedGroups.add(grp);
    }
    if (mergedSocials.length) {
      mergedProfile.socials = mergedSocials;
      const socialsEvidence = group.find((candidate) => candidate.evidence.socials)?.evidence.socials;
      if (socialsEvidence) mergedEvidence.socials = socialsEvidence;
    }
    result.authors[indices[0]!] = {
      profile: mergedProfile,
      identity: undefined,
      primary: anyPrimary,
      evidence: mergedEvidence,
      ...(mergedSocialEvidence.length ? { socialEvidence: mergedSocialEvidence } : {}),
      ...(mergedGroups.size ? { authorshipGroups: [...mergedGroups] } : {}),
    };
    for (let i = 1; i < indices.length; i++) removeIndices.add(indices[i]!);
  }
  if (removeIndices.size > 0) {
    result.authors = result.authors.filter((_, index) => !removeIndices.has(index));
  }
}

function isEntity(value: Entity): boolean {
  return (
    value["@type"] !== undefined ||
    (typeof value["@id"] === "string" && ("name" in value || "headline" in value || "mainEntity" in value))
  );
}

function schemaTypes(value: unknown): Set<string> {
  const values = Array.isArray(value) ? value : [value];
  const types = new Set<string>();
  for (const item of values) {
    const raw = text(item);
    if (!raw) continue;
    const normalized = raw.replace(/^https?:\/\/(?:www\.)?schema\.org\//i, "").replace(/^schema:/i, "");
    if (/^[A-Za-z][\w-]*$/.test(normalized)) types.add(normalized);
  }
  return types;
}

function isProfileWebPageType(types: Set<string>): boolean {
  if (types.has("ProfilePage") || types.has("CollectionPage") || types.has("SearchResultsPage")) return false;
  return types.has("WebPage") || types.has("AboutPage");
}

function isArticleType(types: Set<string>): boolean {
  for (const type of types) {
    if (ARTICLE_TYPES.has(type)) return true;
  }
  return false;
}

function resolveMainEntityOfPageUrls(
  rawMain: unknown,
  path: string,
  context: PageContext,
  resolveReferences: (id: string, local?: IndexedEntity) => IndexedEntity[],
): { explicit: boolean; hasUnparsed: boolean; urls: string[]; field?: string } {
  if (rawMain === undefined || rawMain === null) {
    return { explicit: false, hasUnparsed: false, urls: [] };
  }
  const rawMainItems = Array.isArray(rawMain) ? rawMain.slice(0, MAX_ARRAY_ITEMS) : [rawMain];
  const urls: string[] = [];
  let field: string | undefined;
  let explicit = false;
  let hasUnparsed = false;
  for (const item of rawMainItems) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const itemUrls: string[] = [];
      let refHasUnparsedUrl = false;
      const refId = resolveId(trimmed, context, scriptPathOf(path));
      if (refId) {
        for (const ref of resolveReferences(refId)) {
          if (hasExplicitUrlValue(ref.value.url)) {
            const refUrl = httpUrl(ref.value.url, context.baseUrl);
            if (refUrl) {
              if (!itemUrls.includes(refUrl)) itemUrls.push(refUrl);
            } else {
              refHasUnparsedUrl = true;
            }
          }
        }
      }
      if (refHasUnparsedUrl) {
        explicit = true;
        hasUnparsed = true;
      }
      if (itemUrls.length === 0 && !refHasUnparsedUrl) {
        if (trimmed.startsWith("#") || /^(?:urn:|tag:|did:|doi:|_:)/i.test(trimmed)) continue;
        const direct = httpIdUrl(trimmed, context.baseUrl);
        if (direct && hasUrlFragment(direct) && isPageScopeUrl(direct, context)) continue;
        explicit = true;
        if (direct) itemUrls.push(direct);
        else hasUnparsed = true;
      } else if (itemUrls.length > 0) {
        explicit = true;
      }
      if (!field && itemUrls.length > 0) field = "mainEntityOfPage";
      for (const u of itemUrls) {
        if (!urls.includes(u)) urls.push(u);
      }
    } else if (isRecord(item)) {
      const itemUrls: string[] = [];
      const rawItemUrl =
        item.url === null || (typeof item.url === "string" && item.url.trim() === "") ? undefined : item.url;
      let itemHasUnparsed = false;
      if (rawItemUrl !== undefined) {
        const directUrl = httpUrl(rawItemUrl, context.baseUrl);
        if (directUrl) itemUrls.push(directUrl);
        else itemHasUnparsed = true;
      }
      const rawRefIdValue =
        item["@id"] === null || (typeof item["@id"] === "string" && item["@id"].trim() === "")
          ? undefined
          : item["@id"];
      const rawRefId = text(rawRefIdValue);
      if (rawRefIdValue !== undefined && rawRefId === undefined) {
        itemHasUnparsed = true;
      }
      const trimmedRefId = rawRefId?.trim();
      const refId = trimmedRefId ? resolveId(trimmedRefId, context, scriptPathOf(path)) : undefined;
      if (refId) {
        for (const ref of resolveReferences(refId)) {
          if (hasExplicitUrlValue(ref.value.url)) {
            const refUrl = httpUrl(ref.value.url, context.baseUrl);
            if (refUrl) {
              if (!itemUrls.includes(refUrl)) itemUrls.push(refUrl);
            } else {
              itemHasUnparsed = true;
            }
          }
        }
      }
      if (itemHasUnparsed) {
        explicit = true;
        hasUnparsed = true;
      }
      const directIdUrl =
        itemUrls.length === 0 &&
        !itemHasUnparsed &&
        trimmedRefId &&
        !trimmedRefId.startsWith("#") &&
        !/^(?:urn:|tag:|did:|doi:|_:)/i.test(trimmedRefId)
          ? httpIdUrl(trimmedRefId, context.baseUrl)
          : undefined;
      const isSamePageFragmentRef =
        !!directIdUrl && hasUrlFragment(directIdUrl) && isPageScopeUrl(directIdUrl, context);
      const isNonHttpOrFragmentRef =
        trimmedRefId !== undefined &&
        (trimmedRefId.startsWith("#") || /^(?:urn:|tag:|did:|doi:|_:)/i.test(trimmedRefId) || isSamePageFragmentRef);
      if (itemUrls.length === 0 && !itemHasUnparsed && directIdUrl && !isSamePageFragmentRef) {
        itemUrls.push(directIdUrl);
      }
      if (itemUrls.length > 0 || rawItemUrl !== undefined || (trimmedRefId && !isNonHttpOrFragmentRef)) {
        explicit = true;
        if (itemUrls.length === 0 && trimmedRefId && !isNonHttpOrFragmentRef && !directIdUrl) {
          hasUnparsed = true;
        }
      }
      if (!field && itemUrls.length > 0) {
        field = rawItemUrl ? "mainEntityOfPage.url" : item["@id"] ? "mainEntityOfPage.@id" : "mainEntityOfPage";
      }
      for (const u of itemUrls) {
        if (!urls.includes(u)) urls.push(u);
      }
    } else if (item !== undefined && item !== null) {
      explicit = true;
      hasUnparsed = true;
    }
  }
  return explicit
    ? { explicit: true, hasUnparsed, urls: hasUnparsed ? [] : urls, field: field ?? "mainEntityOfPage" }
    : { explicit: false, hasUnparsed: false, urls: [] };
}

function resolveArticleUrls(
  entity: Entity,
  path: string,
  context: PageContext,
  resolveReferences: (id: string, local?: IndexedEntity) => IndexedEntity[],
): { explicit: boolean; urls: string[]; field?: string } {
  const rawEntityUrl = typeof entity.url === "string" && entity.url.trim() === "" ? undefined : entity.url;
  if (rawEntityUrl !== undefined && rawEntityUrl !== null) {
    const direct = typeof rawEntityUrl === "string" ? httpUrl(rawEntityUrl, context.baseUrl) : undefined;
    return { explicit: true, urls: direct ? [direct] : [], field: "url" };
  }
  const resolved = resolveMainEntityOfPageUrls(entity.mainEntityOfPage, path, context, resolveReferences);
  return resolved.explicit
    ? { explicit: true, urls: resolved.urls, field: resolved.field }
    : { explicit: false, urls: [] };
}

function isCurrentArticle(
  entity: Entity,
  path: string,
  context: PageContext,
  isRootArticle: boolean,
  hasProfilePage: boolean,
  matchesPublisherOnProfile: boolean,
  resolveReferences: (id: string, local?: IndexedEntity) => IndexedEntity[],
  fragments?: IndexedEntity[],
): boolean {
  const candidates = fragments?.length ? fragments : [{ value: entity, path }];
  let explicit = false;
  let hasExplicitDirectUrl = false;
  let hasUnparsedDirectUrl = false;
  let hasUnparsedFallbackUrl = false;
  const directUrls: string[] = [];
  const fallbackUrls: string[] = [];
  for (const fragment of candidates) {
    const resolved = resolveArticleUrls(fragment.value, fragment.path, context, resolveReferences);
    if (resolved.explicit) explicit = true;
    if (resolved.field === "url") {
      hasExplicitDirectUrl = true;
      if (resolved.urls.length === 0) hasUnparsedDirectUrl = true;
    } else if (resolved.explicit && resolved.urls.length === 0) {
      hasUnparsedFallbackUrl = true;
    }
    const target = resolved.field === "url" ? directUrls : fallbackUrls;
    for (const url of resolved.urls) {
      if (!target.includes(url)) target.push(url);
    }
  }
  const urls = hasExplicitDirectUrl
    ? hasUnparsedDirectUrl
      ? []
      : directUrls
    : hasUnparsedFallbackUrl
      ? []
      : fallbackUrls;
  if (isAuthorProfileUrl(context.pageUrl)) {
    if (hasProfilePage || matchesPublisherOnProfile || !explicit) return false;
    return urls.some((candidate) => isPageScopeUrl(candidate, context));
  }
  if (urls.some((candidate) => isAuthorProfileUrl(candidate))) return false;
  if (urls.some((candidate) => isPageScopeUrl(candidate, context))) return true;
  if (explicit) return false;
  return isRootArticle;
}

function personUrlMatchesPage(entity: Entity, context: PageContext): boolean {
  const profileUrl = httpUrl(entity.url, context.baseUrl);
  return !!profileUrl && isPageScopeUrl(profileUrl, context) && isIndividualProfileUrl(profileUrl, context, true);
}

function personIdMatchesPage(entity: Entity, context: PageContext): boolean {
  const idUrl = httpIdUrl(entity["@id"], context.baseUrl);
  return (
    !!idUrl && !hasUrlFragment(idUrl) && isPageScopeUrl(idUrl, context) && isIndividualProfileUrl(idUrl, context, true)
  );
}

function httpIdUrl(value: unknown, baseUrl: string): string | undefined {
  const raw = text(value);
  if (!raw || /^(?:urn:|tag:|did:|doi:|_:)/i.test(raw)) return undefined;
  return httpUrl(raw, baseUrl);
}

function scriptPathOf(path: string): string {
  return path.match(/^script\[\d+\]/)?.[0] ?? "";
}

function resolveId(id: string, context: PageContext, scriptPath?: string): string | undefined {
  const trimmed = id.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  if (/^_:/i.test(trimmed)) return scriptPath ? `${scriptPath}\0${trimmed}` : trimmed;
  if (/^(?:urn:|tag:|did:|doi:)/i.test(trimmed)) return trimmed;
  const resolved = httpUrl(trimmed, context.baseUrl);
  return resolved ? (comparableHttpUrl(resolved, { preserveFragment: true }) ?? resolved) : undefined;
}

function entityKey(entity: Entity, path: string, context: PageContext): string {
  const id = text(entity["@id"]);
  return id ? (resolveId(id, context, scriptPathOf(path)) ?? id) : path;
}

function hasExplicitUrlValue(value: unknown): boolean {
  return value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");
}

function hasUnparsedIdValue(value: unknown, baseUrl: string): boolean {
  if (!hasExplicitUrlValue(value)) return false;
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (trimmed.startsWith("#") || /^(?:urn:|tag:|did:|doi:|_:)/i.test(trimmed)) return false;
  return !httpIdUrl(trimmed, baseUrl);
}

function hasUrlFragment(url: string): boolean {
  return url.includes("#");
}

function isProfileCandidateUrl(url: string, context: PageContext, allowPageUrl = false): boolean {
  return isIndividualProfileUrl(url, context, allowPageUrl);
}

function personCandidate(
  entity: Entity,
  path: string,
  context: PageContext,
  primary: boolean,
  scope: ValueEvidence["scope"],
  sourcePaths?: Record<string, string>,
  urlInfo: PersonUrlInfo = { sharedUrls: [], allClaimedUrls: [], hasAnyUrl: false },
): AuthorCandidate | undefined {
  const profile: Partial<AuthorProfile> = {};
  const evidence: AuthorCandidate["evidence"] = {};
  const sourcePath = (field: string, fallback: string): string => sourcePaths?.[field] ?? fallback;
  const put = <K extends keyof AuthorProfile>(field: K, value: AuthorProfile[K] | undefined, fieldPath: string) => {
    if (value === undefined || value === "") return;
    (profile[field] as AuthorProfile[K]) = value;
    evidence[field] = {
      source: "json-ld",
      sourcePath: fieldPath,
      scope,
      confidence: scope === "page" ? "medium" : "high",
    };
  };
  const givenName = stripHtml(entity.givenName);
  const familyName = stripHtml(entity.familyName);
  const directName = personName(entity.name);
  const synthesizedName = !directName ? personName([givenName, familyName].filter(Boolean).join(" ")) : undefined;
  const name = directName ?? synthesizedName;
  if (name) {
    put(
      "name",
      name,
      directName
        ? sourcePath("name", `${path}.name`)
        : givenName
          ? sourcePath("givenName", `${path}.givenName`)
          : sourcePath("familyName", `${path}.familyName`),
    );
  }
  put("givenName", givenName, sourcePath("givenName", `${path}.givenName`));
  put("familyName", familyName, sourcePath("familyName", `${path}.familyName`));
  const bio = stripHtml(entity.description);
  put("bio", bio && bio.length <= MAX_BIO ? bio : undefined, sourcePath("description", `${path}.description`));
  const role = stripHtml(entity.jobTitle);
  put("designation", role && role.length <= MAX_ROLE ? role : undefined, sourcePath("jobTitle", `${path}.jobTitle`));
  put("avatarUrl", imageUrl(entity.image, context.baseUrl), sourcePath("image", `${path}.image`));
  const directEmail = emailAddress(entity.email);
  const descriptionEmail =
    !directEmail && primary && name && (isAuthorProfileUrl(context.pageUrl) || scope === "profile")
      ? emailAddress(bio)
      : undefined;
  put(
    "email",
    directEmail ?? descriptionEmail,
    directEmail ? sourcePath("email", `${path}.email`) : sourcePath("description", `${path}.description`),
  );
  const socialValues = Array.isArray(entity.sameAs) ? entity.sameAs.slice(0, 100) : [entity.sameAs];
  const socials: NonNullable<AuthorProfile["socials"]> = [];
  const socialEvidence: ValueEvidence[] = [];
  socialValues.forEach((value, index) => {
    const social = socialLink(value, context.baseUrl);
    if (!social) return;
    socials.push(social);
    const basePath = sourcePath("sameAs", `${path}.sameAs`);
    socialEvidence.push({
      source: "json-ld",
      sourcePath: Array.isArray(entity.sameAs) ? `${basePath}[${index}]` : basePath,
      scope,
      confidence: "high",
    });
  });
  if (socials.length) put("socials", socials, sourcePath("sameAs", `${path}.sameAs`));
  if (Object.keys(profile).length === 0) return undefined;
  const explicitUrl = httpUrl(entity.url, context.baseUrl);
  const { sharedUrls, allClaimedUrls, hasAnyUrl } = urlInfo;
  const idUrl = httpIdUrl(entity["@id"], context.baseUrl);
  const rawId = text(entity["@id"]);
  const nonHttpId =
    !idUrl && rawId && /^(?:urn:|tag:|did:|doi:|_:)/i.test(rawId.trim())
      ? resolveId(rawId, context, scriptPathOf(path))
      : undefined;
  const resolvedId = idUrl ?? (nonHttpId && (hasAnyUrl || !!explicitUrl) ? nonHttpId : undefined);
  const fallbackUrl = sharedUrls.length === 1 ? sharedUrls[0] : undefined;
  const preferredUrl = explicitUrl ?? fallbackUrl;
  const preferredHasFragment = !!preferredUrl && hasUrlFragment(preferredUrl);
  const identity = resolvedId ?? preferredUrl;
  const identityKind = resolvedId || preferredHasFragment ? "jsonld-id" : undefined;
  const allowPageUrl = scope === "profile" || (primary && isAuthorProfileUrl(context.pageUrl));
  const explicitIsProfile = !!explicitUrl && isProfileCandidateUrl(explicitUrl, context, allowPageUrl);
  if (explicitIsProfile) {
    const slug = authorSlugFromUrl(explicitUrl);
    if (slug) put("slug", slug, sourcePath("url", `${path}.url`));
  }
  const idProfileFallback =
    sharedUrls.length === 0 && idUrl && !hasUrlFragment(idUrl) && isProfileCandidateUrl(idUrl, context, allowPageUrl)
      ? idUrl
      : undefined;
  const explicitKey = explicitUrl ? (normalizedPageScopeUrl(explicitUrl) ?? comparableHttpUrl(explicitUrl)) : undefined;
  const fallbackKey = fallbackUrl ? (normalizedPageScopeUrl(fallbackUrl) ?? comparableHttpUrl(fallbackUrl)) : undefined;
  const fragmentOf = (url: string): string => {
    const hashIndex = url.indexOf("#");
    return hashIndex >= 0 ? url.slice(hashIndex + 1) : "";
  };
  const upgradeToFallback =
    !!fallbackUrl &&
    !!explicitUrl &&
    !!fallbackKey &&
    fallbackKey === explicitKey &&
    ((hasUrlFragment(explicitUrl) && !hasUrlFragment(fallbackUrl)) ||
      (fragmentOf(explicitUrl) === fragmentOf(fallbackUrl) &&
        comparableHttpUrl(explicitUrl) !== explicitKey &&
        comparableHttpUrl(fallbackUrl) === fallbackKey));
  const profileIdentity = explicitIsProfile
    ? upgradeToFallback
      ? fallbackUrl
      : explicitUrl
    : (fallbackUrl ?? idProfileFallback);
  const claimedProfileIdentities = allClaimedUrls.length > 1 ? allClaimedUrls : undefined;
  return {
    profile,
    identity,
    ...(identityKind ? { identityKind } : {}),
    ...(profileIdentity ? { profileIdentity } : {}),
    ...(claimedProfileIdentities ? { claimedProfileIdentities } : {}),
    primary,
    evidence,
    ...(socialEvidence.length ? { socialEvidence } : {}),
  };
}

function articleCandidate(
  entity: Entity,
  path: string,
  context: PageContext,
  resolveReferences: (id: string, local?: IndexedEntity) => IndexedEntity[],
  allowProfileUrl = false,
  fragments?: IndexedEntity[],
): ArticleCandidate | undefined {
  const candidates = fragments?.length ? fragments : [{ value: entity, path }];
  let title: string | undefined;
  let titlePath: string | undefined;
  let directUrl: string | undefined;
  let directUrlPath: string | undefined;
  let fallbackUrl: string | undefined;
  let fallbackUrlPath: string | undefined;
  let publishedAt: string | undefined;
  let publishedPath: string | undefined;
  for (const fragment of candidates) {
    if (!title) {
      const headline = stripHtml(fragment.value.headline);
      const fragTitle = headline ?? stripHtml(fragment.value.name);
      if (fragTitle) {
        title = fragTitle;
        titlePath = `${fragment.path}.${headline ? "headline" : "name"}`;
      }
    }
    if (!directUrl) {
      const resolved = resolveArticleUrls(fragment.value, fragment.path, context, resolveReferences);
      if (resolved.urls[0]) {
        if (resolved.field === "url") {
          directUrl = resolved.urls[0];
          directUrlPath = `${fragment.path}.url`;
        } else if (!fallbackUrl) {
          fallbackUrl = resolved.urls[0];
          fallbackUrlPath = `${fragment.path}.${resolved.field ?? "mainEntityOfPage"}`;
        }
      }
    }
    if (!publishedAt) {
      const date = dateString(fragment.value.datePublished);
      if (date) {
        publishedAt = date;
        publishedPath = `${fragment.path}.datePublished`;
      }
    }
  }
  const url = directUrl ?? fallbackUrl;
  const urlPath = directUrl ? directUrlPath : fallbackUrlPath;
  if (!title || title.length > MAX_ARTICLE_TITLE || !url || (!allowProfileUrl && isAuthorProfileUrl(url))) {
    return undefined;
  }
  const article = { title, url, ...(publishedAt ? { publishedAt } : {}) };
  return {
    article,
    evidence: { source: "json-ld", sourcePath: path, scope: "article", confidence: "high" },
    fieldPaths: {
      title: titlePath!,
      url: urlPath!,
      ...(publishedAt && publishedPath ? { publishedAt: publishedPath } : {}),
    },
  };
}

function addRelatedPublisher(
  value: unknown,
  path: string,
  result: ExtractedData,
  getLinked: (value: unknown, path: string) => IndexedEntity[],
  references: Map<string, IndexedEntity[]>,
  context: PageContext,
): void {
  for (const linked of getLinked(value, path)) {
    const rawId = text(linked.value["@id"]);
    const resolvedId = rawId ? resolveId(rawId, context, scriptPathOf(linked.path)) : undefined;
    const rawFragments = resolvedId ? (references.get(resolvedId) ?? [linked]) : [linked];
    const isOrg = rawFragments.some((frag) => {
      const types = schemaTypes(frag.value["@type"]);
      return types.has("Organization") || types.has("NewsMediaOrganization");
    });
    if (!isOrg) continue;
    const linkedTypes = schemaTypes(linked.value["@type"]);
    if (linkedTypes.size > 0 && !linkedTypes.has("Organization") && !linkedTypes.has("NewsMediaOrganization")) continue;
    const name = stripHtml(linked.value.name);
    const sourcePath = linked.fieldPaths?.name ?? `${linked.path}.name`;
    if (name)
      result.fields.push({
        field: "editorial.publisher",
        value: name,
        evidence: { source: "json-ld", sourcePath, scope: "publisher", confidence: "high" },
      });
  }
}

function addItemListArticles(value: unknown, path: string, context: PageContext, result: ExtractedData): void {
  if (!Array.isArray(value)) return;
  value.slice(0, 100).forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const item = isRecord(entry.item) ? entry.item : entry;
    if (!isRecord(item)) return;
    const itemTypes = schemaTypes(item["@type"]);
    const typed = isArticleType(itemTypes);
    const untyped = itemTypes.size === 0;
    const headline = stripHtml(item.headline);
    const title = typed ? (headline ?? stripHtml(item.name)) : untyped ? headline : undefined;
    const rawUrl = item.url ?? item["@id"];
    const url = typeof rawUrl === "string" ? httpUrl(rawUrl, context.baseUrl) : undefined;
    if (!title || title.length > MAX_ARTICLE_TITLE || !url || isAuthorProfileUrl(url)) return;
    const basePath = isRecord(entry.item) ? `${path}[${index}].item` : `${path}[${index}]`;
    const publishedAt = dateString(item.datePublished);
    const article = { title, url, ...(publishedAt ? { publishedAt } : {}) };
    result.articles.push({
      article,
      evidence: { source: "json-ld", sourcePath: basePath, scope: "article", confidence: typed ? "high" : "medium" },
      fieldPaths: {
        title: `${basePath}.${headline ? "headline" : "name"}`,
        url: `${basePath}.${item.url ? "url" : "@id"}`,
        ...(publishedAt ? { publishedAt: `${basePath}.datePublished` } : {}),
      },
    });
  });
}
