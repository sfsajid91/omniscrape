import { comparableHttpUrl, httpUrl, isAuthorProfileUrl } from "../values";

export type ParserDocument = Document;
export type ParserElement = Element;

/**
 * Resource limits and safety thresholds enforced during parsing and AST traversal.
 */
export interface ExtractionLimits {
  /**
   * Maximum allowed size in bytes of the incoming HTML markup string.
   * Throws `RangeError` if the HTML byte length exceeds this limit before parsing begins.
   *
   * @default 8388608 (8 MB)
   */
  maxHtmlBytes: number;

  /**
   * Maximum allowed size in bytes for any individual `<script>` tag analyzed during
   * JSON-LD or hydration payload extraction. Scripts exceeding this threshold are
   * safely skipped without halting the parser, and recorded in `issues`.
   *
   * @default 2097152 (2 MB)
   */
  maxScriptBytes: number;

  /**
   * Safety threshold for total AST and JSON nodes traversed during static hydration decoding
   * (e.g. Next.js Flight push chunks, Nuxt devalue graphs, Quintype/Fenrir assignments).
   * Prevents CPU exhaustion and denial-of-service from adversarial or deeply nested payloads.
   *
   * @default 50000
   */
  maxDecodeNodes: number;

  /**
   * Maximum recursion and nesting depth allowed during static hydration and JSON AST traversal.
   * Protects against stack overflows and cyclic structures.
   *
   * @default 128
   */
  maxDecodeDepth: number;
}

/**
 * Default resource and safety thresholds for {@link ExtractionLimits}.
 */
export const DEFAULT_LIMITS: ExtractionLimits = {
  maxHtmlBytes: 8 * 1024 * 1024,
  maxScriptBytes: 2 * 1024 * 1024,
  maxDecodeNodes: 50_000,
  maxDecodeDepth: 128,
};

export interface ScriptData {
  id: string;
  type: string;
  text: string;
  path: string;
}

export interface PageContext {
  document: ParserDocument;
  pageUrl: string;
  baseUrl: string;
  html: string;
  limits: ExtractionLimits;
  includeRawHydration: boolean;
  scripts: ScriptData[];
  scriptsById: Map<string, ScriptData>;
  meta: Map<string, { value: string; path: string }>;
  authorMeta: Array<{ value: string; path: string; separator?: string }>;
  links: Array<{ rel: string; href: string; path: string }>;
  issues: Array<{ sourcePath: string; message: string }>;
}

export function createPageContext(
  document: ParserDocument,
  html: string,
  pageUrl: string,
  limits: ExtractionLimits,
): PageContext {
  const context: PageContext = {
    document,
    html,
    pageUrl,
    baseUrl: pageUrl,
    limits,
    includeRawHydration: false,
    scripts: [],
    scriptsById: new Map(),
    meta: new Map(),
    authorMeta: [],
    links: [],
    issues: [],
  };
  let scriptIndex = 0;
  let metaIndex = 0;
  let linkIndex = 0;
  let hasBase = false;
  for (const element of document.querySelectorAll("script, meta, link, base")) {
    const tag = element.localName;
    if (tag === "script") {
      const path = `script[${scriptIndex++}]`;
      const value = element.textContent ?? "";
      if (Buffer.byteLength(value) > limits.maxScriptBytes) {
        context.issues.push({ sourcePath: path, message: "Script exceeds maxScriptBytes" });
        continue;
      }
      const script: ScriptData = {
        id: element.id,
        type: (element.getAttribute("type") ?? "").split(";")[0]?.toLowerCase().trim() ?? "",
        text: value,
        path,
      };
      context.scripts.push(script);
      if (script.id && !context.scriptsById.has(script.id)) context.scriptsById.set(script.id, script);
    } else if (tag === "meta") {
      const path = `meta[${metaIndex++}]@content`;
      const key = (element.getAttribute("name") || element.getAttribute("property"))?.trim().toLowerCase();
      const value = element.getAttribute("content")?.trim();
      if (key && value) {
        if (!context.meta.has(key)) context.meta.set(key, { value, path });
        if (["author", "article:author", "parsely-author", "cxenseparse:author"].includes(key)) {
          const separator = element.getAttribute("data-separator") ?? undefined;
          context.authorMeta.push({ value, path, ...(separator ? { separator } : {}) });
        }
      }
    } else if (tag === "link") {
      context.links.push({
        rel: (element.getAttribute("rel") ?? "").toLowerCase(),
        href: element.getAttribute("href") ?? "",
        path: `link[${linkIndex++}]@href`,
      });
    } else if (!hasBase) {
      const baseHref = httpUrl(element.getAttribute("href"), pageUrl);
      if (baseHref) {
        hasBase = true;
        context.baseUrl = baseHref;
      }
    }
  }
  return context;
}

export function elementPath(element: ParserElement): string {
  const parts: string[] = [];
  let current: ParserElement | null = element;
  while (current) {
    let index = 1;
    for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === current.localName) index++;
    }
    parts.push(`${current.localName}:nth-of-type(${index})`);
    current = current.parentElement;
  }
  return parts.reverse().join(" > ");
}

const COLLECTIVE_DIRECTORY_SEGMENTS = new Set([
  "team",
  "staff",
  "people",
  "editorial",
  "newsroom",
  "contributors",
  "authors",
  "writers",
  "reporters",
  "journalists",
  "directory",
  "masthead",
]);

const VIEW_QUERY_PARAMS = new Set(["amp", "outputtype", "sort", "order", "orderby"]);

function isViewQueryParam(key: string, value: string): boolean {
  const lower = key.toLowerCase();
  if (lower === "page" || lower === "paged") return /^\d+$/.test(value);
  return VIEW_QUERY_PARAMS.has(lower);
}

interface NormalizedPageUrl {
  normalized: string;
  host: string;
  segments: string[];
  hasRoutingQuery: boolean;
}

function normalizePageScopeUrl(raw: string): NormalizedPageUrl | undefined {
  const comparable = comparableHttpUrl(raw);
  if (!comparable) return undefined;
  try {
    const parsed = new URL(comparable);
    const host = parsed.host.toLowerCase().replace(/^www\./, "");
    const unpaginatedPath = parsed.pathname.replace(/\/page\/\d+\/?$/i, "/");
    const segments = unpaginatedPath
      .split("/")
      .filter(Boolean)
      .map((segment) => segment.toLowerCase());
    let routingSearch = "";
    if (parsed.search) {
      const remaining = new URLSearchParams();
      for (const [key, value] of parsed.searchParams) {
        if (!isViewQueryParam(key, value)) remaining.append(key, value);
      }
      const serialized = remaining.toString();
      if (serialized) routingSearch = `?${serialized}`;
    }
    const normalized = comparableHttpUrl(`${parsed.origin}${unpaginatedPath}${routingSearch}`);
    if (!normalized) return undefined;
    return {
      normalized,
      host,
      segments,
      hasRoutingQuery: routingSearch.length > 0,
    };
  } catch {
    return undefined;
  }
}

interface PageScope {
  pageUrls: Set<string>;
  pageHosts: Set<string>;
}

const pageScopeCache = new WeakMap<PageContext, PageScope>();

function getPageScope(context: PageContext): PageScope {
  const cached = pageScopeCache.get(context);
  if (cached) return cached;
  const pageUrls = new Set<string>();
  const pageHosts = new Set<string>();
  const addUrl = (raw: string) => {
    const info = normalizePageScopeUrl(raw);
    if (!info) return;
    pageUrls.add(info.normalized);
    pageHosts.add(info.host);
  };
  addUrl(context.pageUrl);
  for (const link of context.links) {
    if (!link.rel.split(/\s+/).includes("canonical")) continue;
    const href = httpUrl(link.href, context.baseUrl);
    if (href) addUrl(href);
  }
  const scope = { pageUrls, pageHosts };
  pageScopeCache.set(context, scope);
  return scope;
}

export function normalizedPageScopeUrl(url: string): string | undefined {
  return normalizePageScopeUrl(url)?.normalized;
}

export function isPageScopeUrl(url: string, context: PageContext): boolean {
  const info = normalizePageScopeUrl(url);
  return !!info && getPageScope(context).pageUrls.has(info.normalized);
}

export function isSameHostSiteRootUrl(url: string, context: PageContext): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.pathname !== "/" || parsed.search !== "") return false;
    const host = parsed.host.toLowerCase().replace(/^www\./, "");
    return getPageScope(context).pageHosts.has(host);
  } catch {
    return false;
  }
}

export function isIndividualProfileUrl(url: string, context: PageContext, allowPageUrl = false): boolean {
  const info = normalizePageScopeUrl(url);
  if (!info) return false;
  const { pageUrls, pageHosts } = getPageScope(context);
  if (
    !info.hasRoutingQuery &&
    info.segments.length > 0 &&
    COLLECTIVE_DIRECTORY_SEGMENTS.has(info.segments[info.segments.length - 1]!)
  ) {
    return false;
  }
  if (allowPageUrl && pageUrls.has(info.normalized)) return true;
  if (info.segments.length === 0 && !info.hasRoutingQuery) {
    return !pageHosts.has(info.host);
  }
  if (isAuthorProfileUrl(info.normalized)) return true;
  return !pageUrls.has(info.normalized);
}
