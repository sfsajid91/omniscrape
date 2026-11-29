import type { DomMetaResult } from "../extractors/dom-meta";
import type { HydrationResult } from "../extractors/hydration";
import type { JsonLdResult } from "../extractors/json-ld";
import {
  type ArticleItem,
  type AuthorProfile,
  type EditorialInfo,
  type PageMetadata,
  type ParserOutput,
  ParserOutputSchema,
  type ProvenanceItem,
  type ReviewAuthor,
  type TechStack,
} from "../types";
import { authorSlugFromUrl, comparableHttpUrl, foldLatinDiacritics, isAuthorProfileUrl } from "../values";
import { isIndividualProfileUrl, normalizedPageScopeUrl, type PageContext } from "./context";
import type { AuthorCandidate, ExtractedData, ValueEvidence } from "./evidence";

export interface ResolverInput {
  context: PageContext;
  techStack: TechStack;
  hydration: HydrationResult;
  jsonLd: JsonLdResult;
  domMeta: DomMetaResult;
  includeRawHydration?: boolean;
  includeArticleProvenance?: boolean;
  articleProvenanceMode?: "property" | "item";
  provenanceScope?: "all" | "identity" | "none";
  dedupeAuthorProvenance?: boolean;
}

const AUTHOR_FIELDS = [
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

function provenanceEntity(candidate: AuthorCandidate): string | undefined {
  if (candidate.identityKind === "jsonld-id" && candidate.identity && !/^https?:\/\//i.test(candidate.identity)) {
    return candidate.profileIdentity;
  }
  return candidate.identity ?? candidate.profileIdentity;
}

function provenanceItem(
  context: PageContext,
  field: string,
  value: string | number,
  evidence: ValueEvidence,
  entity?: string,
): ProvenanceItem {
  return { field, value: String(value), ...evidence, sourceUrl: context.pageUrl, ...(entity ? { entity } : {}) };
}

function candidateProvenance(
  context: PageContext,
  candidate: AuthorCandidate,
  fieldPrefix = "author",
): ProvenanceItem[] {
  const items: ProvenanceItem[] = [];
  const entity = provenanceEntity(candidate);
  for (const field of AUTHOR_FIELDS) {
    const value = candidate.profile[field];
    const evidence = candidate.evidence[field];
    if (value !== undefined && evidence)
      items.push(provenanceItem(context, `${fieldPrefix}.${field}`, value, evidence, entity));
  }
  for (const [index, social] of (candidate.profile.socials ?? []).entries()) {
    const evidence = candidate.socialEvidence?.[index] ?? candidate.evidence.socials;
    if (evidence) items.push(provenanceItem(context, `${fieldPrefix}.socials`, social.url, evidence, entity));
  }
  return items;
}

function sameName(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && normalizeName(a) === normalizeName(b);
}

function normalizeName(value: string): string {
  return foldLatinDiacritics(value).replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeSlug(value: string): string {
  const trimmed = value.trim();
  try {
    return decodeURIComponent(trimmed).normalize("NFC").toLowerCase();
  } catch {
    return trimmed.normalize("NFC").toLowerCase();
  }
}

function sameSlug(a: string, b: string): boolean {
  return normalizeSlug(a) === normalizeSlug(b);
}

interface ParsedCmsIdentity {
  source: string;
  publisher: string;
  id: string;
}

function normalizeProfileId(value: string | number): string {
  return String(value).trim();
}

function sameProfileId(a: string | number, b: string | number): boolean {
  return normalizeProfileId(a) === normalizeProfileId(b);
}

function parseCmsIdentity(candidate: AuthorCandidate): ParsedCmsIdentity | undefined {
  const raw = candidate.identity?.trim();
  const source = candidate.evidence.id?.source;
  if (!raw || /^https?:\/\//i.test(raw) || !source?.startsWith("hydration:") || candidate.profile.id === undefined) {
    return undefined;
  }
  const namespace = source.slice("hydration:".length).toLowerCase();
  const id = normalizeProfileId(candidate.profile.id);
  if (!id) return undefined;
  const prefix = `${namespace}@`;
  const suffix = `:${id}`;
  if (!raw.toLowerCase().startsWith(prefix) || !raw.endsWith(suffix)) return undefined;
  const publisher = raw.slice(prefix.length, -suffix.length).toLowerCase();
  if (!publisher) return undefined;
  return { source: namespace, publisher, id };
}

function comparableProfileUrl(url: string): string | undefined {
  return normalizedPageScopeUrl(url) ?? comparableHttpUrl(url);
}

function candidateIdentity(candidate: AuthorCandidate): string | undefined {
  const raw = candidate.identity?.trim();
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) {
    return (
      (candidate.identityKind === "jsonld-id"
        ? comparableHttpUrl(raw, { preserveFragment: true })
        : comparableProfileUrl(raw)) ??
      (raw.replace(/\/+$/, "").toLowerCase() || undefined)
    );
  }
  if (candidate.identityKind === "jsonld-id") return raw;
  const cms = parseCmsIdentity(candidate);
  if (cms) return `${cms.source}@${cms.publisher}:${cms.id}`;
  return raw.replace(/\/+$/, "").toLowerCase() || undefined;
}

function slugOf(candidate: AuthorCandidate): string | undefined {
  const slug = candidate.profile.slug;
  return typeof slug === "string" && slug.trim() ? normalizeSlug(slug) : undefined;
}

type IdentityMatcher = ((a: AuthorCandidate, b: AuthorCandidate) => boolean) & {
  cmsId: (candidate: AuthorCandidate) => string | undefined;
  claimedUrls: (candidate: AuthorCandidate) => Set<string>;
  hasConflictedGraph: (candidate: AuthorCandidate) => boolean;
};

// Build alias components once. A contested component keeps only exact identities:
// accepting any edge in it could create a transitive identity collision.
export function identityIndex(candidates: AuthorCandidate[], pageUrl: string): IdentityMatcher {
  const identities = new Map<AuthorCandidate, string | undefined>();
  const cachedId = (candidate: AuthorCandidate): string | undefined => {
    if (!identities.has(candidate)) identities.set(candidate, candidateIdentity(candidate));
    return identities.get(candidate);
  };
  const host = new URL(pageUrl).host.toLowerCase().replace(/^www\./, "");
  const cmsKey = (candidate: AuthorCandidate): string | undefined => {
    const source = candidate.evidence.id?.source;
    if (!source?.startsWith("hydration:") || candidate.profile.id === undefined) return undefined;
    const id = normalizeProfileId(candidate.profile.id);
    if (!id) return undefined;
    const namespace = source.slice("hydration:".length).toLowerCase();
    const raw = candidate.identity?.trim();
    if (raw && !/^https?:\/\//i.test(raw)) {
      const parsed = parseCmsIdentity(candidate);
      if (!parsed) return undefined;
      const publisher = parsed.publisher.replace(/^www\./, "");
      return `${namespace}@${publisher}:${id}`;
    }
    return `${namespace}@${host}:${id}`;
  };
  const unique = [...new Set(candidates)];
  const parent = unique.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const join = (a: number, b: number) => {
    parent[root(a)] = root(b);
  };
  const exact = new Map<string, number>();
  const profiles = new Map<string, { urls: number[]; graphs: number[] }>();
  const profileGraphs = new Map<string, Set<string>>();
  const graphProfiles = new Map<string, Set<string>>();
  const addClaim = (map: Map<string, Set<string>>, key: string, value: string) => {
    let claims = map.get(key);
    if (!claims) {
      claims = new Set();
      map.set(key, claims);
    }
    claims.add(value);
  };
  const bridges = new Map<string, { urls: number[]; cms: number[] }>();
  const bucket = (map: Map<string, { urls: number[]; cms: number[] }>, key: string) => {
    let value = map.get(key);
    if (!value) {
      value = { urls: [], cms: [] };
      map.set(key, value);
    }
    return value;
  };
  const explicitGraphProfiles = new Map<string, Set<string>>();
  for (const candidate of unique) {
    if (candidate.identityKind !== "jsonld-id") continue;
    const graphKey = cachedId(candidate);
    if (!graphKey) continue;
    const explicit = candidate.profileIdentity && comparableProfileUrl(candidate.profileIdentity);
    if (explicit) addClaim(explicitGraphProfiles, graphKey, explicit);
    for (const claimed of candidate.claimedProfileIdentities ?? []) {
      const normalized = comparableProfileUrl(claimed);
      if (normalized) addClaim(explicitGraphProfiles, graphKey, normalized);
    }
  }
  const graphProfileUrl = (candidate: AuthorCandidate, id: string | undefined): string | undefined => {
    if (candidate.profileIdentity) return comparableProfileUrl(candidate.profileIdentity);
    if (id) {
      const explicit = explicitGraphProfiles.get(id);
      if (explicit?.size) return explicit.size === 1 ? explicit.values().next().value : undefined;
    }
    return undefined;
  };
  unique.forEach((candidate, i) => {
    const id = cachedId(candidate);
    const graph = candidate.identityKind === "jsonld-id";
    if (id) {
      const exactKey = graph ? `graph\0${id}` : `id\0${id}`;
      const prior = exact.get(exactKey);
      if (prior !== undefined) join(i, prior);
      else exact.set(exactKey, i);
    }
    const profile = graph ? graphProfileUrl(candidate, id) : id && /^https?:\/\//i.test(id) ? id : undefined;
    if (graph && id) {
      const explicitClaims = explicitGraphProfiles.get(id);
      if (explicitClaims?.size) {
        for (const claimed of explicitClaims) {
          addClaim(profileGraphs, claimed, id);
          addClaim(graphProfiles, id, claimed);
        }
      } else if (profile) {
        addClaim(profileGraphs, profile, id);
        addClaim(graphProfiles, id, profile);
      }
    }
    if (profile) {
      let group = profiles.get(profile);
      if (!group) {
        group = { urls: [], graphs: [] };
        profiles.set(profile, group);
      }
      (graph ? group.graphs : group.urls).push(i);
    }
    const derivedBridgeSlug = graph && profile && isAuthorProfileUrl(profile) ? authorSlugFromUrl(profile) : undefined;
    const bridgeSlug = slugOf(candidate) ?? (derivedBridgeSlug?.trim() ? normalizeSlug(derivedBridgeSlug) : undefined);
    if (!bridgeSlug) return;
    if (profile) {
      try {
        bucket(bridges, `${new URL(profile).host.toLowerCase().replace(/^www\./, "")}:${bridgeSlug}`).urls.push(i);
      } catch {
        /* Invalid profile URL. */
      }
    } else if (id && cmsKey(candidate)) {
      const parsed = parseCmsIdentity(candidate);
      if (parsed) {
        const publisher = parsed.publisher.replace(/^www\./, "");
        bucket(bridges, `${publisher}:${bridgeSlug}`).cms.push(i);
      }
    }
  });
  for (const group of profiles.values()) {
    if (group.urls.length) for (const graph of group.graphs) join(group.urls[0]!, graph);
  }
  for (const group of bridges.values()) {
    if (!group.urls.length || !group.cms.length) continue;
    for (const url of group.urls) join(url, group.cms[0]!);
    for (const cms of group.cms) join(cms, group.urls[0]!);
  }
  // A shared explicit profile makes the same publisher ID equivalent across sources.
  const cmsAliases = new Map<string, string>();
  const profileIds = new Map<string, string>();
  const canonicalCms = (key: string): string => {
    while (cmsAliases.has(key)) key = cmsAliases.get(key)!;
    return key;
  };
  for (const candidate of unique) {
    const id = cachedId(candidate);
    const cms = cmsKey(candidate);
    if (!id || !/^https?:\/\//i.test(id) || !cms) continue;
    const key = `${id}\0${normalizeProfileId(candidate.profile.id!)}`;
    const previous = profileIds.get(key);
    if (previous) {
      const left = canonicalCms(cms);
      const right = canonicalCms(previous);
      if (left !== right) cmsAliases.set(left, right);
    } else profileIds.set(key, cms);
  }
  const exactCms = new Map<string, number>();
  unique.forEach((candidate, i) => {
    const cms = cmsKey(candidate);
    if (!cms) return;
    const canonical = canonicalCms(cms);
    const prior = exactCms.get(canonical);
    if (prior !== undefined) join(i, prior);
    else exactCms.set(canonical, i);
  });
  const profileCms = new Map<string, Set<string>>();
  const cmsProfiles = new Map<string, Set<string>>();
  for (const candidate of unique) {
    const id = cachedId(candidate);
    const cms = cmsKey(candidate);
    if (!id || !/^https?:\/\//i.test(id) || !cms) continue;
    const canonical = canonicalCms(cms);
    addClaim(profileCms, id, canonical);
    addClaim(cmsProfiles, canonical, id);
  }
  const components = new Map<number, { graphs: Set<string>; urls: Set<string>; cms: Set<string> }>();
  const lookup = new Map<AuthorCandidate, number | undefined>();
  unique.forEach((candidate, i) => {
    const id = cachedId(candidate);
    const key = root(i);
    lookup.set(candidate, key);
    let component = components.get(key);
    if (!component) {
      component = { graphs: new Set(), urls: new Set(), cms: new Set() };
      components.set(key, component);
    }
    if (id && candidate.identityKind === "jsonld-id") component.graphs.add(id);
    else if (id && /^https?:\/\//i.test(id)) component.urls.add(id);
    else if (id && !cmsKey(candidate)) component.cms.add(id);
    const cms = cmsKey(candidate);
    if (cms) component.cms.add(canonicalCms(cms));
    if (candidate.identityKind === "jsonld-id" && id) {
      const explicitClaims = explicitGraphProfiles.get(id);
      if (explicitClaims?.size) {
        for (const claimed of explicitClaims) component.urls.add(claimed);
      } else {
        const profile = graphProfileUrl(candidate, id);
        if (profile) component.urls.add(profile);
      }
    } else {
      const profile = candidate.profileIdentity && comparableProfileUrl(candidate.profileIdentity);
      if (profile) component.urls.add(profile);
    }
  });
  const urlHasCleanCms = (url: string): boolean => (profileCms.get(url)?.size ?? 0) <= 1;
  const exactProfileUrl = (candidate: AuthorCandidate, id: string): string | undefined => {
    if (candidate.identityKind === "jsonld-id") {
      const profile = graphProfileUrl(candidate, id);
      if (!profile) return undefined;
      if ((profileGraphs.get(profile)?.size ?? 0) > 1) return undefined;
      if ((graphProfiles.get(id)?.size ?? 0) > 1) return undefined;
      if (!urlHasCleanCms(profile)) return undefined;
      return profile;
    }
    if (/^https?:\/\//i.test(id)) {
      if (!urlHasCleanCms(id)) return undefined;
      return id;
    }
    const cms = cmsKey(candidate);
    if (!cms) return undefined;
    const canonical = canonicalCms(cms);
    const claimed = cmsProfiles.get(canonical);
    if (claimed?.size !== 1) return undefined;
    const url = claimed.values().next().value!;
    if (!urlHasCleanCms(url)) return undefined;
    return url;
  };
  const contestedComponents = new Set<number>();
  for (const [key, component] of components) {
    if (
      component.graphs.size > 1 ||
      component.urls.size > 1 ||
      component.cms.size > 1 ||
      [...component.urls].some((url) => (profileGraphs.get(url)?.size ?? 0) > 1 || !urlHasCleanCms(url)) ||
      [...component.graphs].some((graphId) => (graphProfiles.get(graphId)?.size ?? 0) > 1) ||
      [...component.cms].some((cms) => (cmsProfiles.get(cms)?.size ?? 0) > 1)
    ) {
      contestedComponents.add(key);
    }
  }
  const signature = (candidate: AuthorCandidate) =>
    JSON.stringify([
      cachedId(candidate),
      candidate.identityKind,
      candidate.identityKind === "jsonld-id"
        ? graphProfileUrl(candidate, cachedId(candidate))
        : candidate.profileIdentity && comparableProfileUrl(candidate.profileIdentity),
      cmsKey(candidate),
      slugOf(candidate),
    ]);
  const signatures = new Map(unique.map((candidate) => [signature(candidate), lookup.get(candidate)!]));
  const componentKey = (candidate: AuthorCandidate): number | undefined => {
    if (lookup.has(candidate)) return lookup.get(candidate);
    const key = signatures.get(signature(candidate));
    lookup.set(candidate, key);
    return key;
  };
  const hasConflictedGraph = (candidate: AuthorCandidate): boolean => {
    if (candidate.identityKind !== "jsonld-id") return false;
    const id = cachedId(candidate);
    return !!id && (graphProfiles.get(id)?.size ?? 0) > 1;
  };
  const matches = (a: AuthorCandidate, b: AuthorCandidate): boolean => {
    if (a === b) return true;
    const left = cachedId(a);
    const right = cachedId(b);
    if (!left || !right) return false;
    if (left === right && (a.identityKind === "jsonld-id") === (b.identityKind === "jsonld-id")) {
      const component = components.get(componentKey(a)!);
      if ((profileCms.get(left)?.size ?? 0) > 1 && !!cmsKey(a) !== !!cmsKey(b)) return false;
      if (
        component &&
        component.cms.size > 1 &&
        cmsKey(a) &&
        cmsKey(b) &&
        (cmsKey(a) && canonicalCms(cmsKey(a)!)) !== (cmsKey(b) && canonicalCms(cmsKey(b)!))
      )
        return false;
      if (hasConflictedGraph(a) || hasConflictedGraph(b)) return false;
      if (component && component.urls.size > 1 && a.identityKind === "jsonld-id") {
        const leftProfile = graphProfileUrl(a, left);
        const rightProfile = graphProfileUrl(b, right);
        return leftProfile === rightProfile;
      }
      return true;
    }
    const leftProfile = exactProfileUrl(a, left);
    const rightProfile = exactProfileUrl(b, right);
    if (leftProfile && leftProfile === rightProfile) return true;
    const key = componentKey(a);
    if (key === undefined || key !== componentKey(b)) return false;
    return !contestedComponents.has(key);
  };
  return Object.assign(matches, {
    cmsId: (candidate: AuthorCandidate): string | undefined => {
      const cms = cmsKey(candidate);
      return cms ? canonicalCms(cms) : undefined;
    },
    claimedUrls: (candidate: AuthorCandidate): Set<string> => {
      const urls = new Set<string>();
      const id = cachedId(candidate);
      if (candidate.identityKind === "jsonld-id") {
        if (id) {
          for (const url of explicitGraphProfiles.get(id) ?? []) urls.add(url);
        }
        const profile = graphProfileUrl(candidate, id);
        if (profile) urls.add(profile);
      } else {
        if (candidate.profileIdentity) {
          const profile = comparableProfileUrl(candidate.profileIdentity);
          if (profile) urls.add(profile);
        }
        const cms = cmsKey(candidate);
        if (cms) {
          for (const url of cmsProfiles.get(canonicalCms(cms)) ?? []) urls.add(url);
        }
      }
      return urls;
    },
    hasConflictedGraph,
  });
}

const GENERIC_BYLINE_NAMES = new Set(["staff reporter", "staff writer", "newsroom", "news desk", "editorial staff"]);

function isStandaloneDomPlaceholder(candidate: AuthorCandidate, allPrimary: AuthorCandidate[]): boolean {
  if (candidate.identity) return false;
  const nameEvidence = candidate.evidence.name;
  if (nameEvidence?.scope !== "byline" || !nameEvidence.source.startsWith("dom")) {
    return false;
  }
  const normalized = normalizeName(candidate.profile.name ?? "");
  if (!GENERIC_BYLINE_NAMES.has(normalized)) return false;
  const groups = candidate.authorshipGroups;
  if (!groups?.length) return true;
  return !allPrimary.some(
    (other) =>
      other !== candidate &&
      other.authorshipGroups?.some((group) => groups.includes(group)) &&
      normalizeName(other.profile.name ?? "") !== normalized,
  );
}

function rank(candidate: AuthorCandidate, allPrimary: AuthorCandidate[] = []): number {
  const evidence = candidate.evidence.name;
  if (!candidate.primary) return 10;
  if (evidence?.scope === "profile") return 0;
  if (evidence?.scope === "byline") return isStandaloneDomPlaceholder(candidate, allPrimary) ? 2 : 1;
  return 3;
}

interface ReviewCandidate {
  candidate: AuthorCandidate;
  reason: ReviewAuthor["reason"];
}

function reviewIdentityMatches(left: AuthorCandidate, right: AuthorCandidate): boolean {
  return sameName(left.profile.name, right.profile.name);
}

function reviewValuesCompatible(left: AuthorCandidate, right: AuthorCandidate): boolean {
  return AUTHOR_FIELDS.every((field) => {
    if (left.profile[field] === undefined || right.profile[field] === undefined) return true;
    if (!left.evidence[field] || !right.evidence[field]) return true;
    if (field === "id") return sameProfileId(left.profile[field]!, right.profile[field]!);
    if (field === "name") return sameName(String(left.profile[field]), String(right.profile[field]));
    if (field === "slug") return sameSlug(String(left.profile[field]), String(right.profile[field]));
    return left.profile[field] === right.profile[field];
  });
}

type AuthorField = (typeof AUTHOR_FIELDS)[number];

function fieldValueKey(field: AuthorField, value: string | number): string {
  if (field === "id") return normalizeProfileId(value);
  if (field === "name") return normalizeName(String(value));
  if (field === "slug") return normalizeSlug(String(value));
  return String(value);
}

function consolidateReview(
  context: PageContext,
  candidates: ReviewCandidate[],
  matches: (a: AuthorCandidate, b: AuthorCandidate) => boolean,
): ReviewAuthor[] {
  interface ReviewGroup {
    order: number;
    reason: ReviewAuthor["reason"];
    candidates: AuthorCandidate[];
    profile: AuthorProfile;
    provenance: ProvenanceItem[];
    evidencedFields: Partial<Record<AuthorField, string>>;
  }
  interface FieldIndex {
    byValue: Map<string, ReviewGroup[]>;
    without: Set<ReviewGroup>;
  }
  interface ReviewBucket {
    groups: ReviewGroup[];
    fields: Record<AuthorField, FieldIndex>;
  }

  const groups: ReviewGroup[] = [];
  const buckets = new Map<ReviewAuthor["reason"], ReviewBucket>();
  const getBucket = (reason: ReviewAuthor["reason"]): ReviewBucket => {
    let bucket = buckets.get(reason);
    if (!bucket) {
      const fields = {} as Record<AuthorField, FieldIndex>;
      for (const field of AUTHOR_FIELDS) {
        fields[field] = { byValue: new Map(), without: new Set() };
      }
      bucket = { groups: [], fields };
      buckets.set(reason, bucket);
    }
    return bucket;
  };
  const addToFieldIndex = (index: FieldIndex, key: string, group: ReviewGroup) => {
    let list = index.byValue.get(key);
    if (!list) {
      list = [];
      index.byValue.set(key, list);
    }
    list.push(group);
  };
  const groupMatches = (group: ReviewGroup, candidate: AuthorCandidate): boolean =>
    group.candidates.every(
      (previous) =>
        (previous.identity || candidate.identity
          ? matches(candidate, previous)
          : reviewIdentityMatches(previous, candidate)) && reviewValuesCompatible(previous, candidate),
    );

  for (const { candidate, reason } of candidates) {
    const evidence = candidateProvenance(context, candidate);
    const bucket = getBucket(reason);
    const evidenced: Array<[AuthorField, string]> = [];
    for (const field of AUTHOR_FIELDS) {
      const value = candidate.profile[field];
      if (value !== undefined && candidate.evidence[field]) {
        evidenced.push([field, fieldValueKey(field, value)]);
      }
    }

    let group: ReviewGroup | undefined;
    if (evidenced.length === 0) {
      group = bucket.groups.find((item) => groupMatches(item, candidate));
    } else {
      let bestField = evidenced[0]![0];
      let bestKey = evidenced[0]![1];
      let bestSize =
        (bucket.fields[bestField].byValue.get(bestKey)?.length ?? 0) + bucket.fields[bestField].without.size;
      for (let i = 1; i < evidenced.length; i++) {
        const [field, key] = evidenced[i]!;
        const size = (bucket.fields[field].byValue.get(key)?.length ?? 0) + bucket.fields[field].without.size;
        if (size < bestSize) {
          bestField = field;
          bestKey = key;
          bestSize = size;
        }
      }
      const index = bucket.fields[bestField];
      const withValue = index.byValue.get(bestKey);
      if (withValue) {
        for (const item of withValue) {
          if ((!group || item.order < group.order) && groupMatches(item, candidate)) group = item;
        }
      }
      for (const item of index.without) {
        if (group && item.order >= group.order) break;
        if (groupMatches(item, candidate)) {
          group = item;
          break;
        }
      }
    }

    if (group) {
      group.candidates.push(candidate);
      for (const field of AUTHOR_FIELDS) {
        if (
          (group.profile[field] === undefined || (field === "name" && group.evidencedFields.name === undefined)) &&
          candidate.profile[field] !== undefined &&
          candidate.evidence[field]
        ) {
          if (field === "id") group.profile.id = candidate.profile.id;
          else group.profile[field] = String(candidate.profile[field]);
        }
      }
      for (const [field, key] of evidenced) {
        if (group.evidencedFields[field] === undefined) {
          group.evidencedFields[field] = key;
          bucket.fields[field].without.delete(group);
          addToFieldIndex(bucket.fields[field], key, group);
        }
      }
      const socialKeys = new Set(
        (group.profile.socials ?? []).map(
          (social) => `${social.platform}\\0${social.url}\\0${social.handle ?? ""}\\0${social.isPersonal}`,
        ),
      );
      for (const social of candidate.profile.socials ?? []) {
        const key = `${social.platform}\\0${social.url}\\0${social.handle ?? ""}\\0${social.isPersonal}`;
        if (!socialKeys.has(key)) {
          socialKeys.add(key);
          group.profile.socials!.push(social);
        }
      }
      group.provenance = dedupeProvenance([...group.provenance, ...evidence]);
    } else {
      const evidencedFields: Partial<Record<AuthorField, string>> = {};
      for (const [field, key] of evidenced) evidencedFields[field] = key;
      const created: ReviewGroup = {
        order: groups.length,
        reason,
        candidates: [candidate],
        profile: {
          ...candidate.profile,
          name: candidate.profile.name ?? "Unknown Author",
          socials: [...(candidate.profile.socials ?? [])],
        },
        provenance: evidence,
        evidencedFields,
      };
      groups.push(created);
      bucket.groups.push(created);
      for (const field of AUTHOR_FIELDS) {
        const key = evidencedFields[field];
        if (key !== undefined) addToFieldIndex(bucket.fields[field], key, created);
        else bucket.fields[field].without.add(created);
      }
    }
  }
  return groups.map(({ reason, profile, provenance }) => ({ reason, author: profile, provenance }));
}

function resolveAuthor(
  context: PageContext,
  candidates: AuthorCandidate[],
  provenance: ProvenanceItem[],
  review: ReviewAuthor[] | undefined,
  fieldPrefix = "author",
  matches = identityIndex(candidates, context.pageUrl),
): AuthorProfile {
  const named = candidates.filter((candidate) => !!candidate.profile.name && !!candidate.evidence.name);
  const primaryList = named.filter((candidate) => candidate.primary);
  const primary = primaryList.sort(
    (a, b) =>
      rank(a, primaryList) - rank(b, primaryList) ||
      Number(!!b.identity) - Number(!!a.identity) ||
      Number(!!slugOf(b)) - Number(!!slugOf(a)),
  );
  const anchor = primary[0];
  const anchorRank = anchor ? rank(anchor, primary) : -1;
  const strongest = anchor ? primary.filter((candidate) => rank(candidate, primary) === anchorRank) : [];
  const identityMatches = new Set(anchor ? candidates.filter((candidate) => matches(anchor, candidate)) : []);
  const hasIdentity = (candidate: AuthorCandidate) => !!candidate.identity;
  const ambiguous =
    !!anchor &&
    strongest.some(
      (candidate) =>
        matches.hasConflictedGraph(candidate) ||
        !sameName(anchor.profile.name, candidate.profile.name) ||
        (hasIdentity(anchor) && hasIdentity(candidate) && !identityMatches.has(candidate)),
    );
  const reviewCandidates: ReviewCandidate[] = [];
  const addReview = (candidate: AuthorCandidate, reason: ReviewAuthor["reason"]) => {
    if (review) reviewCandidates.push({ candidate, reason });
  };
  const flushReview = () => {
    if (review && reviewCandidates.length) review.push(...consolidateReview(context, reviewCandidates, matches));
  };
  if (!anchor || ambiguous) {
    for (const candidate of named) addReview(candidate, ambiguous ? "ambiguous_identity" : "different_identity");
    flushReview();
    return { name: "Unknown Author", socials: [] };
  }

  const matchedFragmentGroups = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.fragmentGroup) continue;
    const scope = candidate.evidence.name?.scope;
    if (
      (identityMatches.has(candidate) &&
        (!candidate.profile.name || sameName(anchor.profile.name, candidate.profile.name))) ||
      (!matches.hasConflictedGraph(anchor) &&
        !hasIdentity(candidate) &&
        sameName(anchor.profile.name, candidate.profile.name) &&
        candidate.primary &&
        (scope === "byline" || scope === "profile"))
    ) {
      matchedFragmentGroups.add(candidate.fragmentGroup);
    }
  }
  const matching: AuthorCandidate[] = [];
  for (const candidate of candidates) {
    if (
      (identityMatches.has(candidate) ||
        (!!candidate.fragmentGroup && matchedFragmentGroups.has(candidate.fragmentGroup))) &&
      (!candidate.profile.name || sameName(anchor.profile.name, candidate.profile.name))
    ) {
      matching.push(candidate);
    } else if (
      !matches.hasConflictedGraph(anchor) &&
      !hasIdentity(candidate) &&
      sameName(anchor.profile.name, candidate.profile.name)
    ) {
      const scope = candidate.evidence.name?.scope;
      if (candidate.primary && (scope === "byline" || scope === "profile")) {
        matching.push(candidate);
      } else {
        const hasNonNameAttributes =
          AUTHOR_FIELDS.some((field) => field !== "name" && candidate.profile[field] !== undefined) ||
          (candidate.profile.socials?.length ?? 0) > 0;
        if (!hasNonNameAttributes && candidate.evidence.name) {
          provenance.push(
            provenanceItem(context, `${fieldPrefix}.name`, candidate.profile.name!, candidate.evidence.name),
          );
        } else {
          addReview(candidate, "different_identity");
        }
      }
    } else {
      addReview(candidate, "different_identity");
    }
  }
  const author: AuthorProfile = { name: anchor.profile.name!, socials: [] };
  const values = new Map<string, string | number>();
  const conflicting = new Set<string>();
  const allEmails = new Set<string>();
  for (const candidate of matching) {
    if (candidate.profile.email) allEmails.add(candidate.profile.email);
    if (Array.isArray(candidate.profile.emails)) {
      for (const e of candidate.profile.emails) if (e) allEmails.add(e);
    }
    for (const field of AUTHOR_FIELDS) {
      const value = candidate.profile[field];
      if (value === undefined || !candidate.evidence[field]) continue;
      const previous = values.get(field);
      if (
        previous !== undefined &&
        previous !== value &&
        !(field === "id" && sameProfileId(previous, value)) &&
        !(field === "name" && sameName(String(previous), String(value))) &&
        !(field === "slug" && sameSlug(String(previous), String(value)))
      )
        conflicting.add(field);
      else if (previous === undefined) values.set(field, value);
    }
  }
  for (const field of AUTHOR_FIELDS) {
    const value = values.get(field);
    if (value === undefined || conflicting.has(field)) continue;
    if (field === "id") author.id = value;
    else author[field] = String(value);
  }
  if (allEmails.size > 0) {
    author.emails = Array.from(allEmails);
    if (!conflicting.has("email") && !author.email) {
      author.email = author.emails[0];
    }
  }
  if (conflicting.has("name")) author.name = "Unknown Author";
  const seenSocials = new Set<string>();
  for (const candidate of matching) {
    if (
      conflicting.size &&
      AUTHOR_FIELDS.some((field) => conflicting.has(field) && candidate.profile[field] !== undefined)
    ) {
      addReview(
        candidate.profile.name
          ? candidate
          : { ...candidate, profile: { ...candidate.profile, name: anchor.profile.name } },
        "conflicting_value",
      );
    }
    for (const item of candidateProvenance(context, candidate, fieldPrefix)) {
      const field = item.field.slice(fieldPrefix.length + 1);
      if (field !== "socials" && !conflicting.has(field)) provenance.push(item);
    }
    if (Array.isArray(candidate.profile.emails)) {
      for (const email of candidate.profile.emails) {
        const evidence = candidate.evidence.email ?? candidate.evidence.name;
        if (evidence)
          provenance.push(
            provenanceItem(context, `${fieldPrefix}.emails`, email, evidence, provenanceEntity(candidate)),
          );
      }
    }
    for (const [index, social] of (candidate.profile.socials ?? []).entries()) {
      if (!social.isPersonal) continue;
      const evidence = candidate.socialEvidence?.[index] ?? candidate.evidence.socials;
      if (!evidence) continue;
      const key = `${social.platform}:${social.url.replace(/\/$/, "")}`;
      if (!seenSocials.has(key)) {
        seenSocials.add(key);
        author.socials.push(social);
      }
      provenance.push(
        provenanceItem(context, `${fieldPrefix}.socials`, social.url, evidence, provenanceEntity(candidate)),
      );
    }
  }
  flushReview();
  return author;
}

function uniqueAuthorshipMembers(
  candidates: AuthorCandidate[],
  matches: (a: AuthorCandidate, b: AuthorCandidate) => boolean,
): AuthorCandidate[] {
  const selected: AuthorCandidate[] = [];
  for (const candidate of candidates) {
    if (
      (candidate.identity && selected.some((existing) => existing.identity && matches(existing, candidate))) ||
      (candidate.fragmentGroup && selected.some((existing) => existing.fragmentGroup === candidate.fragmentGroup))
    ) {
      continue;
    }
    selected.push(candidate);
  }
  return selected;
}

function mapCountsEqual(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([key, count]) => b.get(key) === count);
}

function allNameCounts(members: AuthorCandidate[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const name = normalizeName(member.profile.name ?? "");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

function membershipsAgree(
  left: AuthorCandidate[],
  right: AuthorCandidate[],
  matches: (a: AuthorCandidate, b: AuthorCandidate) => boolean,
): boolean {
  if (left.length !== right.length) return false;
  const leftHasIds = left.some((member) => !!member.identity);
  const rightHasIds = right.some((member) => !!member.identity);
  if (!leftHasIds || !rightHasIds) return mapCountsEqual(allNameCounts(left), allNameCounts(right));
  // Require a unique one-to-one mapping: shared aliases cannot collapse entities.
  const choices = left.map((member) =>
    right
      .map((other, index) =>
        sameName(member.profile.name, other.profile.name) &&
        (member.identity && other.identity ? matches(member, other) : !member.identity && !other.identity)
          ? index
          : -1,
      )
      .filter((index) => index >= 0),
  );
  return (
    choices.every((choice) => choice.length === 1) && new Set(choices.map((choice) => choice[0])).size === right.length
  );
}

function containsStrongest(
  members: AuthorCandidate[],
  strongest: AuthorCandidate[],
  matches: (a: AuthorCandidate, b: AuthorCandidate) => boolean,
): boolean {
  return strongest.every((candidate) =>
    members.some((member) => {
      if (candidate.identity && member.identity) {
        return matches(candidate, member) && sameName(candidate.profile.name, member.profile.name);
      }
      if (!candidate.identity) {
        return sameName(candidate.profile.name, member.profile.name);
      }
      return false;
    }),
  );
}

function resolveAuthors(
  context: PageContext,
  candidates: AuthorCandidate[],
  author: AuthorProfile,
  provenance: ProvenanceItem[],
  review: ReviewAuthor[],
  dedupeAuthorProvenance = false,
  matches = identityIndex(candidates, context.pageUrl),
): AuthorProfile[] {
  if (author.name !== "Unknown Author") {
    if (!dedupeAuthorProvenance) {
      const authorProvenance: ProvenanceItem[] = [];
      resolveAuthor(context, candidates, authorProvenance, undefined, "authors[0]", matches);
      provenance.push(...authorProvenance);
    }
    return [author];
  }
  const primaryList = candidates.filter(
    (candidate) => candidate.primary && !!candidate.profile.name && !!candidate.evidence.name,
  );
  const primary = primaryList.sort(
    (a, b) => rank(a, primaryList) - rank(b, primaryList) || Number(!!b.identity) - Number(!!a.identity),
  );
  const anchor = primary[0];
  if (!anchor) return [];
  const anchorRank = rank(anchor, primary);
  const strongest = primary.filter((candidate) => rank(candidate, primary) === anchorRank);
  if (strongest.length < 2 || strongest.some((candidate) => !candidate.authorshipGroups?.length)) return [];
  const groupKeys: string[] = [];
  for (const candidate of strongest) {
    for (const group of candidate.authorshipGroups ?? []) if (!groupKeys.includes(group)) groupKeys.push(group);
  }
  const groups = groupKeys.map((key) =>
    uniqueAuthorshipMembers(
      candidates.filter(
        (candidate) =>
          candidate.primary &&
          candidate.profile.name &&
          candidate.evidence.name &&
          candidate.authorshipGroups?.includes(key),
      ),
      matches,
    ),
  );
  const hasConflictingExactIdentity = (members: AuthorCandidate[]): boolean => {
    const normalizedExactHttpUrl = (raw: string): string | undefined => {
      const base = comparableProfileUrl(raw);
      if (!base) return undefined;
      const hashIndex = raw.indexOf("#");
      const fragment = hashIndex >= 0 ? raw.slice(hashIndex + 1) : "";
      return fragment ? `${base}#${fragment}` : base;
    };
    const seenIds = new Set<string>();
    const seenNamedIds = new Set<string>();
    const seenNamedProfileClaimants = new Map<string, AuthorCandidate>();
    const seenCms = new Set<string>();
    for (const member of members) {
      const id = candidateIdentity(member);
      const name = member.profile.name ? normalizeName(member.profile.name) : undefined;
      if (id) {
        const normalizedId =
          member.identityKind === "jsonld-id" && /^https?:\/\//i.test(id) ? (normalizedExactHttpUrl(id) ?? id) : id;
        if (seenIds.has(id) || (normalizedId !== id && seenIds.has(normalizedId))) return true;
        seenIds.add(id);
        seenIds.add(normalizedId);
        if (name) {
          seenNamedIds.add(`${id}\0${name}`);
          if (normalizedId !== id) seenNamedIds.add(`${normalizedId}\0${name}`);
        }
      }
      if (name) {
        const allowPageUrl = member.evidence.name?.scope === "profile" || isAuthorProfileUrl(context.pageUrl);
        let hasIndividualClaimedUrl = false;
        for (const url of matches.claimedUrls(member)) {
          if (isIndividualProfileUrl(url, context, allowPageUrl)) {
            hasIndividualClaimedUrl = true;
            const claimKey = `${url}\0${name}`;
            const prior = seenNamedProfileClaimants.get(claimKey);
            if (prior && prior !== member) return true;
            seenNamedProfileClaimants.set(claimKey, member);
          }
        }
        if (!hasIndividualClaimedUrl && member.identityKind === "jsonld-id" && id && /^https?:\/\//i.test(id)) {
          const base = comparableProfileUrl(id);
          if (base && isIndividualProfileUrl(base, context, allowPageUrl)) {
            const claimKey = `${base}\0${name}`;
            const prior = seenNamedProfileClaimants.get(claimKey);
            if (prior && prior !== member) return true;
            seenNamedProfileClaimants.set(claimKey, member);
          }
        }
      }
      const cms = matches.cmsId(member);
      if (cms) {
        if (seenCms.has(cms)) return true;
        seenCms.add(cms);
      }
    }
    const seenIndividualUrls = new Set<string>();
    const cmsSlugClaims = new Set<string>();
    const urlSlugClaims = new Set<string>();
    for (const member of members) {
      const id = candidateIdentity(member);
      const normalizedMemberId =
        member.identityKind === "jsonld-id" && id && /^https?:\/\//i.test(id) ? (normalizedExactHttpUrl(id) ?? id) : id;
      const name = member.profile.name ? normalizeName(member.profile.name) : undefined;
      const allowPageUrl = member.evidence.name?.scope === "profile" || isAuthorProfileUrl(context.pageUrl);
      const claimedUrls = matches.claimedUrls(member);
      for (const url of claimedUrls) {
        if (url !== id && url !== normalizedMemberId && seenIds.has(url)) return true;
        if (isIndividualProfileUrl(url, context, allowPageUrl)) {
          const exactUrls = new Set<string>();
          const addExactRaw = (raw: string) => {
            if (comparableProfileUrl(raw) !== url) return;
            const exact = normalizedExactHttpUrl(raw);
            if (exact) exactUrls.add(exact);
          };
          if (member.profileIdentity) addExactRaw(member.profileIdentity);
          for (const claimed of member.claimedProfileIdentities ?? []) addExactRaw(claimed);
          if (exactUrls.size === 0) exactUrls.add(url);
          for (const exactUrl of exactUrls) {
            if (exactUrl !== id && exactUrl !== normalizedMemberId && seenIds.has(exactUrl)) return true;
            if (seenIndividualUrls.has(exactUrl)) return true;
            seenIndividualUrls.add(exactUrl);
          }
        }
      }
      if (member.identityKind === "jsonld-id" && id && /^https?:\/\//i.test(id)) {
        const base = comparableProfileUrl(id);
        if (base && name && isIndividualProfileUrl(base, context, allowPageUrl)) {
          const claimKey = `${base}\0${name}`;
          const claimant = seenNamedProfileClaimants.get(claimKey);
          if (
            base !== id &&
            base !== normalizedMemberId &&
            (seenNamedIds.has(claimKey) || (claimant !== undefined && claimant !== member))
          ) {
            return true;
          }
        }
      }
      const slug = slugOf(member);
      if (name && slug) {
        const cms = matches.cmsId(member);
        const directUrls = new Set<string>();
        if (member.identityKind !== "jsonld-id" && id && /^https?:\/\//i.test(id)) directUrls.add(id);
        if (member.profileIdentity) {
          const profile = comparableProfileUrl(member.profileIdentity);
          if (profile) directUrls.add(profile);
        }
        for (const url of claimedUrls) directUrls.add(url);

        if (cms && directUrls.size === 0) {
          const parsed = parseCmsIdentity(member);
          if (parsed) {
            const publisher = parsed.publisher.replace(/^www\./, "");
            const key = `${publisher}:${slug}\0${name}`;
            if (urlSlugClaims.has(key)) return true;
            cmsSlugClaims.add(key);
          }
        } else if (!cms && directUrls.size > 0) {
          for (const url of directUrls) {
            try {
              const urlHost = new URL(url).host.toLowerCase().replace(/^www\./, "");
              const key = `${urlHost}:${slug}\0${name}`;
              if (cmsSlugClaims.has(key)) return true;
              urlSlugClaims.add(key);
            } catch {
              /* Invalid URL. */
            }
          }
        }
      }
    }
    return false;
  };
  if (groups.some((members) => members.length < 2 || hasConflictingExactIdentity(members))) return [];
  const identityCount = (members: AuthorCandidate[]) => members.filter((member) => !!member.identity).length;
  let first = groups[0];
  let bestIdentities = first ? identityCount(first) : -1;
  for (let i = 1; i < groups.length; i++) {
    const count = identityCount(groups[i]!);
    if (count > bestIdentities) {
      first = groups[i];
      bestIdentities = count;
    }
  }
  if (
    !first ||
    groups.some((members, index) => groups.slice(index + 1).some((other) => !membershipsAgree(members, other, matches)))
  )
    return [];
  if (!containsStrongest(first, strongest, matches)) return [];
  const authors: AuthorProfile[] = [];
  const coAuthorProvenance: ProvenanceItem[] = [];
  const coAuthorReview: ReviewAuthor[] = [];
  for (const [index, member] of first.entries()) {
    const matching = member.identity
      ? candidates
          .filter((candidate) => matches(member, candidate))
          .filter(
            (candidate) =>
              !!candidate.identity &&
              (!candidate.profile.name || sameName(member.profile.name, candidate.profile.name)),
          )
      : member.fragmentGroup
        ? candidates.filter(
            (candidate) =>
              candidate.fragmentGroup === member.fragmentGroup &&
              (!candidate.profile.name || sameName(member.profile.name, candidate.profile.name)),
          )
        : [member];
    const authorProvenance: ProvenanceItem[] = [];
    const authorReview: ReviewAuthor[] = [];
    const resolved = resolveAuthor(context, matching, authorProvenance, authorReview, `authors[${index}]`, matches);
    if (resolved.name === "Unknown Author") return [];
    authors.push(resolved);
    coAuthorProvenance.push(...authorProvenance);
    coAuthorReview.push(...authorReview);
  }
  provenance.push(...coAuthorProvenance);
  review.push(...coAuthorReview);
  return authors;
}

function normalizeArticleUrl(raw: string): string {
  return comparableHttpUrl(raw) ?? raw.replace(/#.*$/, "").replace(/\/+$/, "");
}

function resolveArticles(
  context: PageContext,
  sources: ExtractedData[],
  provenance: ProvenanceItem[],
  options?: {
    includeArticleProvenance?: boolean;
    articleProvenanceMode?: "property" | "item";
    provenanceScope?: "all" | "identity" | "none";
  },
): ArticleItem[] {
  const articles: ArticleItem[] = [];
  const byUrl = new Map<string, number>();
  const trackProvenance =
    options?.includeArticleProvenance !== false &&
    options?.provenanceScope !== "identity" &&
    options?.provenanceScope !== "none";
  const itemMode = options?.articleProvenanceMode === "item";

  for (const source of sources) {
    for (const candidate of source.articles) {
      const { article, evidence, fieldPaths } = candidate;
      const normalizedUrl = normalizeArticleUrl(article.url);
      let index = byUrl.get(normalizedUrl);
      if (index === undefined) {
        index = articles.length;
        byUrl.set(normalizedUrl, index);
        articles.push({ ...article });
      }
      const accepted = articles[index]!;
      if (!accepted.publishedAt && article.publishedAt) accepted.publishedAt = article.publishedAt;
      if (!trackProvenance) continue;
      if (itemMode) {
        provenance.push(provenanceItem(context, `articles[${index}]`, accepted.url, evidence));
      } else {
        for (const field of ["title", "url", "publishedAt"] as const) {
          const value = article[field];
          if (value === undefined) continue;
          const matches = field === "url" ? normalizeArticleUrl(value) === normalizedUrl : value === accepted[field];
          if (!matches) continue;
          provenance.push(
            provenanceItem(context, `articles[${index}].${field}`, value, {
              ...evidence,
              sourcePath: fieldPaths?.[field] ?? `${evidence.sourcePath}.${field}`,
            }),
          );
        }
      }
    }
  }
  return articles;
}

function isUtcMidnight(value: string): boolean {
  return /T00:00:00(?:\.000)?Z$/.test(value);
}

function isDateConcordant(a: string, b: string): boolean {
  if (a === b) return true;
  const timeA = Date.parse(a);
  const timeB = Date.parse(b);
  if (Number.isNaN(timeA) || Number.isNaN(timeB)) return false;
  if (Math.abs(timeA - timeB) <= 60000) return true;
  const dateA = a.slice(0, 10);
  const dateB = b.slice(0, 10);
  return dateA === dateB && (isUtcMidnight(a) || isUtcMidnight(b));
}

function sourcePriority(source: string): number {
  if (source.startsWith("json-ld")) return 3;
  if (source.startsWith("hydration")) return 2;
  if (source.startsWith("dom:meta")) return 1;
  return 0;
}

function resolveFields(
  context: PageContext,
  sources: ExtractedData[],
  provenance: ProvenanceItem[],
): { editorial: EditorialInfo; metadata: PageMetadata } {
  const editorial: EditorialInfo = {};
  const metadata: PageMetadata = {};
  const allFields = sources.flatMap((source) => source.fields);
  const precisePublicationTime = allFields.some(
    (item) => item.field === "metadata.publishedTime" && item.evidence.confidence !== "low",
  );
  const fields = precisePublicationTime
    ? allFields.filter((item) => item.field !== "metadata.publishedTime" || item.evidence.confidence !== "low")
    : allFields;
  const conflicts = new Set<string>();
  const values = new Map<string, { value: string | number; priority: number }>();
  for (const { field, value, evidence } of fields) {
    const priority = sourcePriority(evidence.source);
    if (values.has(field)) {
      const existing = values.get(field)!;
      if (existing.value !== value) {
        if (
          (field === "metadata.publishedTime" || field === "metadata.modifiedTime") &&
          typeof existing.value === "string" &&
          typeof value === "string" &&
          isDateConcordant(existing.value, value)
        ) {
          const existingMidnight = isUtcMidnight(existing.value);
          const incomingMidnight = isUtcMidnight(value);
          if (existingMidnight !== incomingMidnight) {
            if (!incomingMidnight) {
              values.set(field, { value, priority });
            }
          } else if (priority > existing.priority) {
            values.set(field, { value, priority });
          }
        } else {
          conflicts.add(field);
        }
      }
    } else {
      values.set(field, { value, priority });
    }
  }
  for (const field of conflicts)
    context.issues.push({ sourcePath: field, message: `Conflicting values for ${field}; left missing` });
  for (const [field, entry] of values) {
    if (conflicts.has(field)) continue;
    const value = entry.value;
    switch (field) {
      case "editorial.ownerName":
        editorial.ownerName = String(value);
        break;
      case "editorial.ownerId":
        editorial.ownerId = value;
        break;
      case "editorial.ownerEmail":
        editorial.ownerEmail = String(value);
        break;
      case "editorial.assigneeName":
        editorial.assigneeName = String(value);
        break;
      case "editorial.assigneeId":
        editorial.assigneeId = value;
        break;
      case "editorial.publisher":
        editorial.publisher = String(value);
        break;
      case "metadata.title":
        metadata.title = String(value);
        break;
      case "metadata.description":
        metadata.description = String(value);
        break;
      case "metadata.canonicalUrl":
        metadata.canonicalUrl = String(value);
        break;
      case "metadata.ogImage":
        metadata.ogImage = String(value);
        break;
      case "metadata.language":
        metadata.language = String(value);
        break;
      case "metadata.publishedTime":
        metadata.publishedTime = String(value);
        break;
      case "metadata.modifiedTime":
        metadata.modifiedTime = String(value);
        break;
      default:
        continue;
    }
  }
  for (const { field, value, evidence } of fields) {
    if (conflicts.has(field)) continue;
    const accepted = values.get(field);
    if (!accepted) continue;
    if (
      accepted.value === value ||
      ((field === "metadata.publishedTime" || field === "metadata.modifiedTime") &&
        typeof accepted.value === "string" &&
        typeof value === "string" &&
        isDateConcordant(accepted.value, value))
    ) {
      provenance.push(provenanceItem(context, field, value, evidence));
    }
  }
  return { editorial, metadata };
}

function dedupeProvenance(items: ProvenanceItem[]): ProvenanceItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.field}\0${item.value}\0${item.source}\0${item.sourceUrl}\0${item.sourcePath}\0${item.scope}\0${item.confidence}\0${item.entity ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveParserOutput(input: ResolverInput): ParserOutput {
  const { context } = input;
  const sources = [input.hydration, input.jsonLd, input.domMeta];
  const collected: ProvenanceItem[] = [];
  const review: ReviewAuthor[] = [];
  const authorCandidates = sources.flatMap((source) => source.authors);
  const matches = identityIndex(authorCandidates, context.pageUrl);
  const author = resolveAuthor(context, authorCandidates, collected, review, "author", matches);
  const authors = resolveAuthors(
    context,
    authorCandidates,
    author,
    collected,
    review,
    input.dedupeAuthorProvenance ?? false,
    matches,
  );
  const articles = resolveArticles(context, sources, collected, input);
  const { editorial, metadata } = resolveFields(context, sources, collected);
  const rawProvenance = input.provenanceScope === "none" ? [] : dedupeProvenance(collected);
  const provenance =
    input.provenanceScope === "identity"
      ? rawProvenance.filter((item) => !item.field.startsWith("articles["))
      : rawProvenance;
  return ParserOutputSchema.parse({
    url: context.pageUrl,
    parsedAt: new Date().toISOString(),
    techStack: input.techStack,
    author,
    authors,
    editorial,
    articles,
    metadata,
    provenance,
    review,
    issues: context.issues,
    ...(input.includeRawHydration ? { rawHydration: input.hydration.raw } : {}),
  });
}
