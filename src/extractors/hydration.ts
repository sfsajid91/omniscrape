import { parse } from "acorn";
import type { PageContext } from "../core/context";
import { type AuthorCandidate, type ExtractedData, emptyExtraction, type ValueEvidence } from "../core/evidence";
import type { ArticleItem, AuthorProfile } from "../types";
import {
  authorSlugFromUrl,
  comparableHttpUrl,
  dateString,
  emailAddress,
  httpUrl,
  imageUrl,
  isAuthorProfileUrl,
  isRecord,
  personName,
  socialLink,
  stripHtml,
  text,
} from "../values";
import { parseFlightRecords, recoverFlightNewlineScript, type ScriptParseResult } from "./hydration/flight";
import { decodeNuxt3 } from "./hydration/nuxt";
import { correlateQuintypeCollectionEntities, publisherNamespace, quintypeRoot } from "./hydration/quintype";
import {
  type AstNode,
  assignmentName,
  evaluateStatic,
  type StaticEvalBudget,
  StaticEvalLimitError,
} from "./hydration/static-eval";

export type HydrationResult = ExtractedData;

const MAX_ITEMS = 100;
const MAX_ARTICLE_TITLE = 300;
const MAX_BIO = 2000;
const MAX_ROLE = 200;
const MAX_FLIGHT_REPAIRS = 32;
// Only names that reliably denote an article list become articles. Generic
// `items`/`content` keys belong to menus and layout state on many sites.
const COLLECTION_KEYS = new Set(["articles", "stories", "posts", "recentArticles", "stream"]);
const AUTHOR_KEYS = new Set(["author", "authors", "authorData", "profile", "contributor", "contributors", "person"]);
const EXPLICIT_NON_PERSON_TYPES = new Set([
  "organization",
  "newsmediaorganization",
  "publisher",
  "corporation",
  "brand",
  "website",
  "webpage",
  "image",
  "imageobject",
  "tag",
  "category",
]);
const QUINTYPE_KEYS = new Set([
  "qtLoadedData",
  "qtData",
  "qt",
  "window.qtLoadedData",
  "window.qtData",
  "window.qt",
  "globalThis.qtLoadedData",
  "globalThis.qtData",
  "globalThis.qt",
  "self.qtLoadedData",
  "self.qtData",
  "self.qt",
]);
const ASSIGNMENT_MARKER =
  /__NUXT__|Fusion\.globalContent|INITIAL_STATE|PRELOADED_STATE|\b(?:(?:window|globalThis|self)\s*\.\s*)?(?:qtLoadedData|qtData|qt)\s*=/;

type Source = { value: unknown; path: string; name: string; origins?: WeakMap<object, string> };

function resolveHydrationSourceName(key: string | undefined): string | undefined {
  if (!key) return undefined;
  if (key === "__NUXT__") return "nuxt2";
  if (key === "Fusion.globalContent") return "fusion";
  if (key === "__INITIAL_STATE__" || key === "__PRELOADED_STATE__") return "window-state";
  if (QUINTYPE_KEYS.has(key)) return "quintype-loaded";
  return undefined;
}

export function extractHydrationData(context: PageContext): HydrationResult {
  const result = emptyExtraction();
  const scriptParseResults = new Map<string, ScriptParseResult>();
  const recoveredFlightPrograms = new Map<string, AstNode>();
  const sources: Source[] = [];
  const rawTruncated: Array<{ source: string; path: string; value: unknown }> = [];
  const evaluationIssues = new Set<string>();
  const budget: StaticEvalBudget = {
    nodes: 0,
    maxNodes: context.limits.maxDecodeNodes,
    maxDepth: context.limits.maxDecodeDepth,
    parsedBytes: 0,
    maxParsedBytes: context.limits.maxScriptBytes,
  };
  let evaluationNodes = 0;
  const aggregateNodeLimit = context.limits.maxDecodeNodes * 8;
  const add = (value: unknown, path: string, name: string, origins?: WeakMap<object, string>) => {
    if (value != null) sources.push({ value, path, name, origins });
  };
  const addQuintype = (value: unknown, path: string, sourceName: string) => {
    const root = quintypeRoot(value, path);
    add(root.value, root.path, sourceName);
    correlateQuintypeCollectionEntities(root.value, root.path, sourceName, context, result);
  };
  const evaluateAndRecord = (initializer: AstNode, path: string, sourcePath: string, sourceName: string): void => {
    if (evaluationNodes >= aggregateNodeLimit) {
      const issueKey = "aggregate-evaluation";
      if (!evaluationIssues.has(issueKey)) {
        evaluationIssues.add(issueKey);
        context.issues.push({ sourcePath, message: "Hydration aggregate evaluation limit exceeded" });
      }
      return;
    }
    const evalBudget: StaticEvalBudget = {
      ...budget,
      nodes: 0,
      maxNodes: Math.min(budget.maxNodes, aggregateNodeLimit - evaluationNodes),
    };
    try {
      const value = evaluateStatic(initializer, new Map(), 0, evalBudget);
      budget.parsedBytes = evalBudget.parsedBytes;
      if (sourceName === "quintype-loaded") addQuintype(value, path, sourceName);
      else add(value, path, sourceName);
    } catch (error) {
      budget.parsedBytes = evalBudget.parsedBytes;
      if (error instanceof StaticEvalLimitError) {
        const issueKey = `${sourcePath}\0${error.message}`;
        if (!evaluationIssues.has(issueKey)) {
          evaluationIssues.add(issueKey);
          context.issues.push({ sourcePath, message: error.message });
        }
        if (context.includeRawHydration) {
          rawTruncated.push({ source: sourceName, path, value: "[Truncated]" });
        }
      } else {
        context.issues.push({ sourcePath, message: "Unsupported static hydration initializer" });
      }
    } finally {
      evaluationNodes += Math.min(evalBudget.nodes, evalBudget.maxNodes);
    }
  };
  const parseScript = (script: { text: string; path: string; type?: string }): ScriptParseResult => {
    const previous = scriptParseResults.get(script.path);
    if (previous) return previous;
    let parsed: ScriptParseResult;
    try {
      parsed = {
        program: parse(script.text, {
          ecmaVersion: "latest",
          sourceType: script.type === "module" ? "module" : "script",
        }) as unknown as AstNode,
      };
    } catch (error) {
      parsed = { error };
    }
    scriptParseResults.set(script.path, parsed);
    return parsed;
  };

  for (const script of context.scripts) {
    try {
      if (script.id === "static-page") {
        addQuintype(JSON.parse(script.text) as unknown, script.path, "quintype");
      } else if (script.id === "__NEXT_DATA__") {
        const data = JSON.parse(script.text) as unknown;
        add(getPath(data, ["props", "pageProps"]) ?? data, `${script.path}#props.pageProps`, "next-pages");
      } else if (script.id === "__NUXT_DATA__") {
        const decoded = decodeNuxt3(script.text, context, script.path);
        if (decoded !== undefined) add(decoded, script.path, "nuxt3");
      } else if (script.id === "fenrir-client-data") {
        try {
          add(JSON.parse(script.text) as unknown, script.path, "fenrir");
        } catch {
          const parsed = parseScript(script);
          if ("error" in parsed) {
            context.issues.push({ sourcePath: script.path, message: "Malformed hydration script" });
            continue;
          }
          const declaration = (parsed.program.body as AstNode[]).find((statement) => {
            if (statement.type !== "VariableDeclaration") return false;
            return (statement.declarations as AstNode[]).some((item) => {
              const identifier = item.id as AstNode;
              return identifier.type === "Identifier" && identifier.name === "fenrirClientData";
            });
          });
          const declarator =
            declaration &&
            (declaration.declarations as AstNode[]).find((item) => {
              const identifier = item.id as AstNode;
              return identifier.type === "Identifier" && identifier.name === "fenrirClientData";
            });
          const initializer = declarator?.init as AstNode | undefined;
          if (!initializer) {
            context.issues.push({ sourcePath: script.path, message: "Malformed hydration script" });
            continue;
          }
          evaluateAndRecord(initializer, `${script.path}@fenrirClientData`, script.path, "fenrir");
        }
      }
    } catch {
      context.issues.push({ sourcePath: script.path, message: "Malformed hydration JSON" });
    }
  }

  for (const script of context.scripts) {
    if (
      script.id === "static-page" ||
      script.id === "__NEXT_DATA__" ||
      script.id === "__NUXT_DATA__" ||
      script.id === "fenrir-client-data"
    )
      continue;
    if (script.type && !["text/javascript", "application/javascript", "module"].includes(script.type)) continue;
    const hasFlightMarker = script.text.includes("__next_f");
    const hasAssignmentMarker = ASSIGNMENT_MARKER.test(script.text);
    if (!hasFlightMarker && !hasAssignmentMarker) continue;
    const parsed = parseScript(script);
    if ("error" in parsed) {
      if (hasFlightMarker) {
        context.issues.push({ sourcePath: script.path, message: "Malformed Flight script" });
        let candidateText = script.text;
        let currentError: unknown = parsed.error;
        for (let attempt = 0; attempt < MAX_FLIGHT_REPAIRS; attempt++) {
          const repaired = recoverFlightNewlineScript(candidateText, currentError);
          if (repaired === undefined || repaired === candidateText) break;
          candidateText = repaired;
          try {
            recoveredFlightPrograms.set(
              script.path,
              parse(candidateText, {
                ecmaVersion: "latest",
                sourceType: script.type === "module" ? "module" : "script",
              }) as unknown as AstNode,
            );
            break;
          } catch (nextError) {
            currentError = nextError;
          }
        }
      } else if (hasAssignmentMarker)
        context.issues.push({ sourcePath: script.path, message: "Malformed hydration script" });
      continue;
    }
    if (!hasAssignmentMarker) continue;
    for (const statement of parsed.program.body as AstNode[]) {
      if (statement.type === "VariableDeclaration") {
        for (const declarator of statement.declarations as AstNode[]) {
          const identifier = declarator.id as AstNode | undefined;
          const initializer = declarator.init as AstNode | undefined;
          if (identifier?.type !== "Identifier" || typeof identifier.name !== "string" || !initializer) continue;
          const key = identifier.name;
          const sourceName = resolveHydrationSourceName(key);
          if (!sourceName) continue;
          evaluateAndRecord(initializer, `${script.path}@${key}`, script.path, sourceName);
        }
        continue;
      }
      const expression = statement.type === "ExpressionStatement" ? (statement.expression as AstNode) : undefined;
      if (expression?.type !== "AssignmentExpression" || expression.operator !== "=") continue;
      const key = assignmentName(expression.left as AstNode);
      const sourceName = resolveHydrationSourceName(key);
      if (!sourceName) continue;
      evaluateAndRecord(expression.right as AstNode, `${script.path}@${key}`, script.path, sourceName);
    }
  }
  const flightScripts = context.scripts.filter(
    (script) =>
      script.text.includes("__next_f") &&
      (!script.type || ["text/javascript", "application/javascript", "module"].includes(script.type)),
  );
  for (const record of parseFlightRecords(flightScripts, context, scriptParseResults, recoveredFlightPrograms))
    add(record.value, record.path, "next-app", record.origins);

  let traversalNodes = 0;
  for (const source of sources) {
    if (traversalNodes >= aggregateNodeLimit) {
      context.issues.push({ sourcePath: source.path, message: "Hydration aggregate traversal limit exceeded" });
      break;
    }
    const traversalBudget = {
      ...budget,
      nodes: 0,
      maxNodes: Math.min(budget.maxNodes, aggregateNodeLimit - traversalNodes),
    };
    collect(source.value, source.path, source.name, context, result, traversalBudget, source.origins);
    traversalNodes += Math.min(traversalBudget.nodes, traversalBudget.maxNodes);
  }
  if (context.includeRawHydration) {
    result.raw = safeRaw(
      [...sources.map((s) => ({ source: s.name, path: s.path, value: s.value })), ...rawTruncated],
      context,
    );
  }
  const articlePaths = new Set<string>();
  result.articles = result.articles.filter(({ evidence }) => {
    if (articlePaths.has(evidence.sourcePath)) return false;
    articlePaths.add(evidence.sourcePath);
    return true;
  });
  return result;
}

function collect(
  root: unknown,
  rootPath: string,
  source: string,
  context: PageContext,
  out: ExtractedData,
  budget: StaticEvalBudget,
  origins?: WeakMap<object, string>,
): void {
  type Walk = {
    value: unknown;
    path: string;
    parentKey?: string;
    depth: number;
    blocked: boolean;
    inStory: boolean;
    inPost: boolean;
    inCollection: boolean;
    inAuthorCollection: boolean;
    nonPrimary: boolean;
  };
  const stack: Walk[] = [
    {
      value: root,
      path: rootPath,
      depth: 0,
      blocked: false,
      inStory: false,
      inPost: false,
      inCollection: false,
      inAuthorCollection: false,
      nonPrimary: false,
    },
  ];
  const seen = new WeakMap<object, Set<string>>();
  const seenEditorial = new Set<string>();
  const emittedRelations = new WeakMap<object, Set<string>>();
  const isQuintype = source.toLowerCase().includes("quintype");
  const quintypeAuthorPage = isQuintype && isRecord(root) && isRecord(root.author) && !isRecord(root.story);
  const blockedKeys = new Set(["user", "currentUser", "loggedInUser", "session", "viewer"]);
  const collectionKeys = new Set([
    "authorCollection",
    "blog",
    "linked-story",
    "linked-stories",
    "linkedStory",
    "linkedStories",
    "relatedStories",
    "related-stories",
    "relatedStory",
    "related-story",
    "relatedArticles",
    "related-articles",
    "mostPopularArticles",
    "most-popular-articles",
  ]);
  const nonAuthorKeys = new Set(["owner", "assignee", "editor", "editorialOwner"]);
  const nonPrimaryKeys = new Set([
    "config",
    "seo-metadata",
    "seoMetadata",
    "blog",
    "linked-story",
    "linked-stories",
    "linkedStory",
    "linkedStories",
    "related",
    "relatedStories",
    "related-stories",
    "relatedStory",
    "related-story",
    "relatedArticles",
    "related-articles",
    "recommendations",
    "mostPopularArticles",
    "most-popular-articles",
    "comments",
    "comment",
    "responses",
    "latestAuthors",
    "relatedAuthors",
    "mostRead",
    "popular",
    "trending",
    "menuGroups",
    "menu",
    "navigation",
    "nav",
  ]);
  while (stack.length) {
    const current = stack.pop()!;
    const { value, parentKey, depth, blocked, inStory, inPost, inCollection, inAuthorCollection, nonPrimary } = current;
    const path = value && typeof value === "object" ? (origins?.get(value) ?? current.path) : current.path;
    if (++budget.nodes > budget.maxNodes) {
      context.issues.push({ sourcePath: path, message: "Hydration traversal limit exceeded" });
      break;
    }
    if (depth > budget.maxDepth) {
      context.issues.push({ sourcePath: path, message: "Hydration depth limit exceeded" });
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const typedPerson =
      !Array.isArray(value) &&
      (hasPersonType(value as Record<string, unknown>) || isAuthorProfileResource(value as Record<string, unknown>));
    const explicitAuthorPath = AUTHOR_KEYS.has(parentKey ?? "") || (parentKey === "mainEntity" && typedPerson);
    const contextKey =
      (inStory ? 1 : 0) |
      (inCollection ? 2 : 0) |
      (blocked ? 4 : 0) |
      (nonPrimary ? 8 : 0) |
      (explicitAuthorPath ? 16 : 0) |
      (inPost ? 32 : 0) |
      (inAuthorCollection ? 64 : 0);
    let contexts = seen.get(value);
    if (!contexts) {
      contexts = new Set();
      seen.set(value, contexts);
    }
    const visitKey = `${contextKey}:${AUTHOR_KEYS.has(parentKey ?? "") ? parentKey : ""}`;
    const duplicate = contexts.has(visitKey);
    if (duplicate && (!explicitAuthorPath || Array.isArray(value))) continue;
    contexts.add(visitKey);
    if (Array.isArray(value)) {
      const remaining = Math.max(0, budget.maxNodes - budget.nodes - stack.length);
      const length = Math.min(value.length, remaining);
      if (length < value.length)
        context.issues.push({ sourcePath: path, message: "Hydration array traversal limit exceeded" });
      for (let i = length - 1; i >= 0; i--)
        stack.push({
          value: value[i],
          path: `${path}[${i}]`,
          parentKey,
          depth: depth + 1,
          blocked,
          inStory,
          inPost,
          inCollection,
          inAuthorCollection,
          nonPrimary,
        });
      continue;
    }
    const obj = value as Record<string, unknown>;
    const explicitNonPerson = hasNonPersonType(obj);
    const personSpecific = hasPersonSpecificShape(obj) || (isAuthorProfileResource(obj) && !!text(obj.fullName));
    const pageProfileRoute = isAuthorProfileUrl(context.pageUrl);
    const profileResourceTarget =
      isAuthorProfileResource(obj) && pageProfileRoute && !hasExplicitDifferentUrl(obj, context);
    const currentRelation = inStory && AUTHOR_KEYS.has(parentKey ?? "") && !blocked && !inCollection && !nonPrimary;
    const profileResourceDifferent =
      isAuthorProfileResource(obj) && pageProfileRoute && hasExplicitDifferentUrl(obj, context);
    const primary =
      !blocked &&
      !inCollection &&
      !nonPrimary &&
      !explicitNonPerson &&
      !profileResourceDifferent &&
      (currentRelation || (explicitAuthorPath && (!inStory || profileResourceTarget)));
    const candidateAllowed =
      !blocked &&
      !inCollection &&
      !explicitNonPerson &&
      (explicitAuthorPath || personSpecific || profileResourceTarget);
    const flatQuintype = isQuintype && parentKey === "story" && !inCollection && !nonPrimary && !blocked;
    if (flatQuintype) {
      const nameAliases = ["author-name", "author_name", "authorName"].filter((key) => personName(obj[key]));
      const idAliases = ["author-id", "author_id", "authorId"].filter(
        (key) =>
          (typeof obj[key] === "string" && !!text(obj[key])) ||
          (typeof obj[key] === "number" && Number.isFinite(obj[key])),
      );
      for (const nameKey of nameAliases) {
        for (const idKey of idAliases.length ? idAliases : [undefined]) {
          const projection: Record<string, unknown> = { name: obj[nameKey] };
          const sourcePaths: Partial<Record<"name" | "id", string>> = { name: `${path}.${nameKey}` };
          if (idKey) {
            projection.id = obj[idKey];
            sourcePaths.id = `${path}.${idKey}`;
          }
          const candidate = authorCandidate(projection, path, source, context, true, "byline", sourcePaths);
          if (candidate)
            pushAuthorCandidate(
              { ...candidate, authorshipGroups: [hydrationAuthorshipGroup(source, path)] },
              projection,
              path,
              source,
              context,
              out,
              false,
            );
        }
      }
    }
    const relationGroup = explicitAuthorPath
      ? `${visitKey}:${hydrationAuthorshipGroup(source, current.path, parentKey)}`
      : undefined;
    let relationDuplicate = false;
    if (relationGroup) {
      let groups = emittedRelations.get(obj);
      if (!groups) {
        groups = new Set();
        emittedRelations.set(obj, groups);
      }
      relationDuplicate = groups.has(relationGroup);
      groups.add(relationGroup);
    }
    const scope: "profile" | "byline" = !nonPrimary && (profileResourceTarget || !inStory) ? "profile" : "byline";
    if (
      !relationDuplicate &&
      candidateAllowed &&
      parentKey === "author" &&
      isRecord(obj.profile) &&
      !hasNonPersonType(obj.profile) &&
      extractAuthorName(obj.profile)
    ) {
      const outerId =
        typeof obj.authorId === "string"
          ? obj.authorId.trim() || undefined
          : typeof obj.authorId === "number" && Number.isFinite(obj.authorId)
            ? obj.authorId
            : undefined;
      const combined = { ...obj.profile, id: outerId ?? obj.profile.id ?? obj.profile.legacy_id };
      const candidate = authorCandidate(combined, `${path}.profile`, source, context, primary, scope);
      if (candidate)
        pushAuthorCandidate(
          currentRelation
            ? { ...candidate, authorshipGroups: [hydrationAuthorshipGroup(source, current.path, parentKey)] }
            : candidate,
          combined,
          `${path}.profile`,
          source,
          context,
          out,
          inPost && candidate.primary && !nonPrimary && !inCollection,
        );
    } else if (
      !relationDuplicate &&
      !(isQuintype && parentKey === "story") &&
      candidateAllowed &&
      extractAuthorName(obj) &&
      !blockedKeys.has(parentKey ?? "") &&
      !nonAuthorKeys.has(parentKey ?? "")
    ) {
      let candidateObj = obj;
      if (
        profileResourceTarget &&
        ![obj.url, obj.profileUrl].map((value) => httpUrl(value, context.baseUrl)).some(Boolean)
      )
        candidateObj = { ...obj, url: context.pageUrl };
      const candidate = authorCandidate(
        candidateObj,
        path,
        source,
        context,
        primary || (profileResourceTarget && !nonPrimary),
        scope,
      );
      if (candidate)
        pushAuthorCandidate(
          currentRelation
            ? { ...candidate, authorshipGroups: [hydrationAuthorshipGroup(source, current.path, parentKey)] }
            : candidate,
          candidateObj,
          path,
          source,
          context,
          out,
          inPost && candidate.primary && !nonPrimary && !inCollection,
        );
    }
    if (duplicate) continue;
    if (!nonPrimary && (!inCollection || inAuthorCollection)) collectEditorial(obj, path, source, out, seenEditorial);
    const isQuintypeCollection = isQuintype && obj.type === "collection";
    if (isQuintypeCollection) addArticles(obj, path, source, context, out);
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      const child = obj[key];
      const childPath = `${path}.${key}`;
      if (
        collectionKeys.has(key) ||
        COLLECTION_KEYS.has(key) ||
        (key === "collection" && isQuintype) ||
        (key === "content" && (parentKey === "author" || parentKey === "authorData" || parentKey === "profile"))
      ) {
        addArticles(child, childPath, source, context, out);
      }
      if (
        child &&
        typeof child === "object" &&
        !(key === "profile" && parentKey === "author" && obj.authorId !== undefined)
      ) {
        if (budget.nodes + stack.length >= budget.maxNodes) {
          context.issues.push({ sourcePath: path, message: "Hydration traversal limit exceeded" });
          break;
        }
        const cardCollection = ["cards", "feed", "teasers"].includes(key) && isStoryCardArray(child, context.baseUrl);
        const childCollection =
          inCollection ||
          isQuintypeCollection ||
          collectionKeys.has(key) ||
          COLLECTION_KEYS.has(key) ||
          (key === "collection" && isQuintype) ||
          cardCollection ||
          (key === "content" && isListingContainer(obj));
        const childStory = inStory || ["story", "article", "current", "entry", "blogPost", "post"].includes(key);
        const childPost = inPost || key === "post";
        const childNonPrimary = nonPrimary || nonPrimaryKeys.has(key);
        const childAuthorCollection =
          quintypeAuthorPage &&
          !childNonPrimary &&
          (inAuthorCollection || (!inStory && !inCollection && (key === "authorCollection" || key === "collection")));
        stack.push({
          value: child,
          path: childPath,
          parentKey: key,
          depth: depth + 1,
          blocked: blocked || blockedKeys.has(key) || nonAuthorKeys.has(key),
          inStory: childStory,
          inPost: childPost,
          inCollection: childCollection,
          inAuthorCollection: childAuthorCollection,
          nonPrimary: childNonPrimary,
        });
      }
    }
  }
}

function isListingContainer(value: Record<string, unknown>): boolean {
  return value.type === "lineup" && Array.isArray(value.content);
}

function isStoryCardArray(value: unknown, baseUrl: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.some(
    (item) =>
      isRecord(item) &&
      (item.itemType === "story" ||
        (!!text(item.title ?? item.headline) && ["url", "slug", "path"].some((key) => httpUrl(item[key], baseUrl)))),
  );
}

function isAuthorProfileResource(value: Record<string, unknown>): boolean {
  return (
    value.__typename === "AuthorProfileResourceType" ||
    value.__isResolvedResourceInterface === "AuthorProfileResourceType"
  );
}

function hasExplicitDifferentUrl(value: Record<string, unknown>, context: PageContext): boolean {
  const explicit = [value.url, value.profileUrl].map((item) => httpUrl(item, context.baseUrl)).find(Boolean);
  if (!explicit) return false;
  return comparableHttpUrl(explicit) !== comparableHttpUrl(context.pageUrl);
}

function hydrationAuthorshipGroup(source: string, path: string, parentKey?: string): string {
  const groupPath = parentKey && AUTHOR_KEYS.has(parentKey) ? path.replace(/\[\d+\]$/, "") : path;
  return `hydration:${source}:${groupPath}`;
}

function pushAuthorCandidate(
  candidate: AuthorCandidate,
  obj: Record<string, unknown>,
  path: string,
  source: string,
  context: PageContext,
  out: ExtractedData,
  allowPostBioEmail = false,
): void {
  const directEmail = emailAddress(obj.email);
  const socialEmail = isRecord(obj.socialLinks) ? emailAddress(obj.socialLinks.email) : undefined;
  const bio = profileBio(obj);
  const bioEmail = bio && emailAddress(bio);
  const allowBioEmail = candidate.evidence.bio?.scope === "profile" || allowPostBioEmail;
  const emails = [
    ...(directEmail ? [{ value: directEmail, path: `${path}.email` }] : []),
    ...(socialEmail ? [{ value: socialEmail, path: `${path}.socialLinks.email` }] : []),
    ...(bioEmail && candidate.profile.name && allowBioEmail ? [{ value: bioEmail, path: bioPath(obj, path) }] : []),
  ];
  const unique = [...new Map(emails.map((item) => [item.value, item])).values()];
  if (unique.length > 1) {
    if (candidate.identity) {
      for (const email of unique)
        out.authors.push({
          ...candidate,
          profile: { ...candidate.profile, email: email.value },
          evidence: {
            ...candidate.evidence,
            email: { source: `hydration:${source}`, sourcePath: email.path, scope: "profile", confidence: "medium" },
          },
        });
    } else {
      for (const email of unique)
        context.issues.push({ sourcePath: email.path, message: "Conflicting values for author.email; left missing" });
      out.authors.push({
        ...candidate,
        profile: { ...candidate.profile, email: undefined },
        evidence: { ...candidate.evidence, email: undefined },
      });
    }
    return;
  }
  const email = unique[0];
  if (email && candidate.profile.email !== email.value) {
    out.authors.push({
      ...candidate,
      profile: { ...candidate.profile, email: email.value },
      evidence: {
        ...candidate.evidence,
        email: { source: `hydration:${source}`, sourcePath: email.path, scope: "profile", confidence: "medium" },
      },
    });
  } else out.authors.push(candidate);
}

function profileBio(obj: Record<string, unknown>): string | undefined {
  for (const key of ["bio", "description", "shortBio", "longBio"]) {
    if (obj[key] === undefined) continue;
    const value = obj[key];
    if (Array.isArray(value)) {
      const pieces = value
        .slice(0, MAX_ITEMS)
        .map((item) => (isRecord(item) ? (item.plaintext ?? item.html) : item))
        .map((item) => stripHtml(item))
        .filter((item): item is string => !!item);
      if (pieces.length) return pieces.join(" ");
    } else if (isRecord(value)) {
      const plain = stripHtml(value.plaintext ?? value.html);
      if (plain) return plain;
    } else {
      const plain = stripHtml(value);
      if (plain) return plain;
    }
  }
  return undefined;
}
function bioPath(obj: Record<string, unknown>, path: string): string {
  return `${path}.${["bio", "description", "shortBio", "longBio"].find((key) => obj[key] !== undefined) ?? "bio"}`;
}

function hasPersonType(value: Record<string, unknown>): boolean {
  const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  return types.some((type) => typeof type === "string" && type.toLowerCase().split(/[/#]/).pop() === "person");
}

function hasNonPersonType(value: Record<string, unknown>): boolean {
  if (hasPersonType(value) || isAuthorProfileResource(value)) return false;
  const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  const normalized = types
    .filter((type): type is string => typeof type === "string" && !!type.trim())
    .map((type) => type.trim().toLowerCase().split(/[/#]/).pop() ?? "");
  // A hybrid type such as ["Person", "Employee"] still describes a person.
  if (normalized.length > 0 && !normalized.includes("person")) return true;
  const secondaryTypes = [value.type, value.__typename]
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    .filter((entry): entry is string => typeof entry === "string" && !!entry.trim())
    .map((entry) => entry.trim().toLowerCase().split(/[/#]/).pop() ?? "");
  return secondaryTypes.some((entry) => EXPLICIT_NON_PERSON_TYPES.has(entry));
}

function hasPersonSpecificShape(value: Record<string, unknown>): boolean {
  const hasNameParts = !!(
    text(value.givenName) ||
    text(value.familyName) ||
    (text(value.firstName) && text(value.lastName)) ||
    (text(value.first_name) && text(value.last_name))
  );
  const hasAuthorId = ["authorId", "author_id", "naturalId", "legacy_id", "muckrackId"].some(
    (key) =>
      (typeof value[key] === "string" && !!text(value[key])) ||
      (typeof value[key] === "number" && Number.isFinite(value[key])),
  );
  const hasSocial =
    (Array.isArray(value.socials) && value.socials.length > 0) ||
    !!(value.linkedin || value.linkedIn || value.twitter || value.instagram || value.socialUrl);
  const hasRoleAndBio =
    !!(text(value.designation) || text(value.job_title) || text(value.jobTitle)) &&
    !!(text(value.bio) || text(value.description));
  const hasProfileUrl = !!(text(value.profileUrl) || text(value.profile_url));
  const hasEmailWithPersonSignal = !!text(value.email) && (hasNameParts || hasSocial || hasProfileUrl);
  return hasNameParts || hasAuthorId || hasSocial || hasRoleAndBio || hasProfileUrl || hasEmailWithPersonSignal;
}

function extractAuthorName(obj: Record<string, unknown>): { name: string; property: string } | undefined {
  const nameKey = ["name", "display_name", "displayName", "fullName", "author-name", "author_name", "authorName"].find(
    (key) => personName(obj[key]),
  );
  if (nameKey) {
    const name = personName(obj[nameKey]);
    if (name) return { name, property: nameKey };
  }
  const firstKey = ["givenName", "firstName", "first_name"].find((key) => text(obj[key]));
  const lastKey = ["familyName", "lastName", "last_name"].find((key) => text(obj[key]));
  const first = firstKey ? text(obj[firstKey]) : undefined;
  const last = lastKey ? text(obj[lastKey]) : undefined;
  if (first && last) {
    const combined = personName(`${first} ${last}`);
    if (combined) return { name: combined, property: firstKey! };
  }
  return undefined;
}

function authorCandidate(
  obj: Record<string, unknown>,
  path: string,
  source: string,
  context: PageContext,
  primary: boolean,
  scope: "profile" | "byline",
  sourcePaths?: Partial<Record<"name" | "id", string>>,
): AuthorCandidate | undefined {
  const profile: Partial<AuthorProfile> = {};
  const evidence: AuthorCandidate["evidence"] = {};
  const confidence = primary ? "high" : "medium";
  const put = <K extends keyof AuthorProfile>(key: K, val: AuthorProfile[K] | undefined, property: string) => {
    if (val === undefined || val === "") return;
    (profile as Record<string, unknown>)[key] = val;
    evidence[key] = {
      source: `hydration:${source}`,
      sourcePath: sourcePaths?.[key as "name" | "id"] ?? `${path}.${property}`,
      scope,
      confidence,
    };
  };
  const extractedName = extractAuthorName(obj);
  put("name", extractedName?.name, extractedName?.property ?? "name");
  const idKey = ["id", "_id", "authorId", "naturalId", "legacy_id", "author-id", "author_id"].find(
    (key) =>
      (typeof obj[key] === "string" && !!text(obj[key])) || (typeof obj[key] === "number" && Number.isFinite(obj[key])),
  );
  const rawId = idKey ? obj[idKey] : undefined;
  const id =
    typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" && Number.isFinite(rawId) ? rawId : undefined;
  if (id !== undefined && id !== "") put("id", id, idKey ?? "id");
  put("slug", text(obj.slug), "slug");
  const designationKey = ["designation", "role", "job_title", "jobTitle", "title"].find((key) => text(obj[key]));
  const designation = designationKey ? text(obj[designationKey]) : text(getPath(obj, ["metadata", "designation"]));
  put(
    "designation",
    designation && designation.length <= MAX_ROLE ? designation : undefined,
    designationKey ?? "metadata.designation",
  );
  const bio = profileBio(obj);
  put("bio", bio && bio.length <= MAX_BIO ? bio : undefined, bioPath(obj, path).slice(path.length + 1));
  const imageKeys = ["avatarUrl", "avatar", "image", "imageUrl", "photo", "avatar-url"];
  const imageKey =
    imageKeys.find((key) => imageUrl(obj[key], context.baseUrl)) ??
    (imageUrl(getPath(obj, ["profileImage", "thumbnails", "square", "url"]), context.baseUrl)
      ? "profileImage.thumbnails.square.url"
      : undefined);
  const imageValue = imageKey?.includes(".") ? getPath(obj, imageKey.split(".")) : imageKey ? obj[imageKey] : undefined;
  put("avatarUrl", imageUrl(imageValue, context.baseUrl), imageKey ?? "avatarUrl");
  const directEmail = emailAddress(obj.email);
  put(
    "email",
    directEmail ?? (isRecord(obj.socialLinks) ? emailAddress(obj.socialLinks.email) : undefined),
    directEmail ? "email" : "socialLinks.email",
  );
  const socials: NonNullable<AuthorProfile["socials"]> = [];
  const socialEvidence: NonNullable<AuthorCandidate["socialEvidence"]> = [];
  const candidates: Array<{ value: unknown; path: string }> = [];
  if (Array.isArray(obj.socials))
    obj.socials.forEach((value, index) => candidates.push({ value, path: `${path}.socials[${index}]` }));
  if (Array.isArray(obj.sameAs))
    obj.sameAs.forEach((value, index) => candidates.push({ value, path: `${path}.sameAs[${index}]` }));
  else if (obj.sameAs !== undefined) candidates.push({ value: obj.sameAs, path: `${path}.sameAs` });
  for (const key of [
    "linkedIn",
    "linkedin",
    "twitter",
    "x",
    "instagram",
    "facebook",
    "youtube",
    "github",
    "threads",
    "bluesky",
    "muckrack",
  ]) {
    if (obj[key] !== undefined) candidates.push({ value: obj[key], path: `${path}.${key}` });
  }
  if (isRecord(obj.socialLinks))
    for (const [key, value] of Object.entries(obj.socialLinks)) {
      if (key !== "email") candidates.push({ value, path: `${path}.socialLinks.${key}` });
    }
  const seenSocials = new Set<string>();
  for (const candidate of candidates) {
    const url = socialLink(
      isRecord(candidate.value) ? (candidate.value.url ?? candidate.value.href) : candidate.value,
      context.baseUrl,
    );
    if (url && !seenSocials.has(url.url)) {
      seenSocials.add(url.url);
      socials.push(url);
      socialEvidence.push({ source: `hydration:${source}`, sourcePath: candidate.path, scope, confidence: "medium" });
    }
  }
  if (socials.length) put("socials", socials, "socials");
  if (!profile.name) return undefined;
  const explicitUrl = [obj.profileUrl, obj.url].map((value) => httpUrl(value, context.baseUrl)).find(Boolean);
  if (!profile.slug && explicitUrl) {
    const slug = authorSlugFromUrl(explicitUrl);
    if (slug) put("slug", slug, "profileUrl");
  }
  const identity =
    explicitUrl ?? (id !== undefined && id !== "" ? `${source}@${publisherNamespace(context)}:${id}` : undefined);
  return { profile, identity, primary, evidence, socialEvidence };
}

function normalizeComparableUrl(rawUrl: string): string {
  return comparableHttpUrl(rawUrl) ?? rawUrl;
}

function addArticles(value: unknown, path: string, source: string, context: PageContext, out: ExtractedData): void {
  const listKey = isRecord(value)
    ? ["items", "content", "nodes", "edges", "stories", "articles"].find((key) => Array.isArray(value[key]))
    : undefined;
  const listPath = listKey ? `${path}.${listKey}` : path;
  const entries: unknown[] = Array.isArray(value)
    ? value
    : listKey && isRecord(value)
      ? (value[listKey] as unknown[])
      : [];
  const hearstContent = source === "next-pages" && listPath.endsWith(".author.content");
  const slugBase =
    source.startsWith("quintype") || hearstContent ? new URL("/", context.pageUrl).href : context.baseUrl;
  const comparablePageUrl = normalizeComparableUrl(context.pageUrl);
  for (let i = 0; i < Math.min(entries.length, MAX_ITEMS); i++) {
    const entry = entries[i];
    if (!isRecord(entry)) continue;
    const edgeNode = listKey === "edges" && isRecord(entry.node) ? entry.node : undefined;
    const container = edgeNode ?? entry;
    const item = isRecord(container.story) ? container.story : container;
    const itemPath = edgeNode
      ? `${listPath}[${i}].node${isRecord(container.story) ? ".story" : ""}`
      : isRecord(container.story)
        ? `${listPath}[${i}].story`
        : `${listPath}[${i}]`;
    const title = text(item.title ?? item.headline);
    const urlKey = ["url", "link", "canonicalUrl", "canonical_url", "permalink"].find((key) =>
      httpUrl(item[key], context.baseUrl),
    );
    const routeKey =
      urlKey ?? (httpUrl(item.slug, slugBase) ? "slug" : httpUrl(item.path, context.baseUrl) ? "path" : undefined);
    let url = routeKey ? httpUrl(item[routeKey], routeKey === "slug" ? slugBase : context.baseUrl) : undefined;
    const section = isRecord(item.section) ? text(item.section.slug) : undefined;
    const slug = text(item.slug);
    if (hearstContent && routeKey === "slug" && section && slug && !/[/:]/.test(slug)) {
      url = httpUrl(`${section.replace(/^\/+|\/+$/g, "")}/${slug}/`, slugBase);
    }
    if (!title || title.length > MAX_ARTICLE_TITLE || !url) continue;
    if (isAuthorProfileUrl(url) || normalizeComparableUrl(url) === comparablePageUrl) continue;
    const dateKey = ["publishedAt", "published_at", "date", "publishDate", "publish_from", "first-published-at"].find(
      (key) => dateString(item[key]),
    );
    const date = dateKey ? dateString(item[dateKey]) : undefined;
    const article: ArticleItem = { title: stripHtml(title) ?? title, url, ...(date ? { publishedAt: date } : {}) };
    const evidence: ValueEvidence = {
      source: `hydration:${source}`,
      sourcePath: itemPath,
      scope: "article",
      confidence: "medium",
    };
    const titleKey = text(item.title) ? "title" : "headline";
    out.articles.push({
      article,
      evidence,
      fieldPaths: {
        title: `${itemPath}.${titleKey}`,
        url: `${itemPath}.${routeKey}`,
        ...(date && dateKey ? { publishedAt: `${itemPath}.${dateKey}` } : {}),
      },
    });
  }
}
function collectEditorial(
  obj: Record<string, unknown>,
  path: string,
  source: string,
  out: ExtractedData,
  seenEditorial: Set<string>,
): void {
  for (const [key, field] of [
    ["owner-name", "editorial.ownerName"],
    ["ownerName", "editorial.ownerName"],
    ["owner-id", "editorial.ownerId"],
    ["ownerId", "editorial.ownerId"],
    ["assignee-name", "editorial.assigneeName"],
    ["assigneeName", "editorial.assigneeName"],
    ["assignee-id", "editorial.assigneeId"],
    ["assigneeId", "editorial.assigneeId"],
    ["publisher", "editorial.publisher"],
    ["publisher-name", "editorial.publisher"],
  ] as const) {
    const value = /(?:-id|Id)$/.test(key)
      ? typeof obj[key] === "number" && Number.isFinite(obj[key])
        ? obj[key]
        : text(obj[key])
      : text(obj[key]);
    if (value !== undefined && value !== "") {
      const tupleKey = `${field}:${value}`;
      if (seenEditorial.has(tupleKey)) continue;
      seenEditorial.add(tupleKey);
      addField(out, field, value, source, `${path}.${key}`, "publisher");
    }
  }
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

function getPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function safeRaw(value: unknown, context: PageContext): unknown {
  const ancestors = new Set<object>();
  let count = 0;
  let truncated = false;
  const maxNodes = context.limits.maxDecodeNodes;
  const maxDepth = context.limits.maxDecodeDepth;

  const clone = (item: unknown, depth: number): unknown => {
    if (++count > maxNodes || depth > maxDepth) {
      truncated = true;
      return "[Truncated]";
    }
    if (typeof item === "bigint") return `${item.toString()}n`;
    if (item === null || item === undefined) return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : null;
    if (typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "function" || typeof item === "symbol") return undefined;
    if (typeof item !== "object") return undefined;

    if (ancestors.has(item)) return "[Circular]";

    if (item instanceof Date) {
      return Number.isFinite(item.getTime()) ? item.toISOString() : null;
    }
    if (item instanceof RegExp) {
      return item.toString();
    }
    if (ArrayBuffer.isView(item)) {
      return `[${item.constructor.name}(${item.byteLength})]`;
    }

    ancestors.add(item);
    try {
      if (item instanceof Set) {
        const arr: unknown[] = [];
        for (const entry of item) {
          if (count >= maxNodes) {
            truncated = true;
            arr.push("[Truncated]");
            break;
          }
          const cloned = clone(entry, depth + 1);
          arr.push(cloned === undefined ? null : cloned);
        }
        return arr;
      }
      if (item instanceof Map) {
        const obj: Record<string, unknown> = {};
        for (const [k, v] of item.entries()) {
          if (count >= maxNodes) {
            truncated = true;
            obj["[Truncated]"] = true;
            break;
          }
          const key =
            k === null || (typeof k !== "object" && typeof k !== "function")
              ? String(k)
              : Array.isArray(k)
                ? "[Array]"
                : "[Object]";
          if (key === "__proto__") continue;
          const cloned = clone(v, depth + 1);
          if (cloned !== undefined) obj[key] = cloned;
        }
        return obj;
      }
      if (Array.isArray(item)) {
        const arr: unknown[] = [];
        for (let i = 0; i < item.length; i++) {
          if (count >= maxNodes) {
            truncated = true;
            arr.push("[Truncated]");
            break;
          }
          const cloned = clone(item[i], depth + 1);
          arr.push(cloned === undefined ? null : cloned);
        }
        return arr;
      }
      const obj: Record<string, unknown> = {};
      for (const key in item as Record<string, unknown>) {
        if (!Object.hasOwn(item, key) || key === "__proto__") continue;
        if (count >= maxNodes) {
          truncated = true;
          obj["[Truncated]"] = true;
          break;
        }
        const cloned = clone((item as Record<string, unknown>)[key], depth + 1);
        if (cloned !== undefined) obj[key] = cloned;
      }
      return obj;
    } finally {
      ancestors.delete(item);
    }
  };

  try {
    const result = clone(value, 0);
    if (truncated) {
      context.issues.push({ sourcePath: "rawHydration", message: "Raw hydration snapshot truncated" });
    }
    return result;
  } catch {
    return undefined;
  }
}
