import type { PageContext } from "../../core/context";
import { isRecord } from "../../values";
import { type AstNode, isAstNode } from "./static-eval";

export type ScriptParseResult = { program: AstNode } | { error: unknown };
export type FlightOutput = { value: unknown; path: string; origins: WeakMap<object, string> };

function isWhitespaceChar(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 0xa0;
}

function skipWsBackwards(script: string, idx: number): number {
  while (idx >= 0 && isWhitespaceChar(script.charCodeAt(idx))) idx--;
  return idx;
}

function skipWsForward(script: string, idx: number): number {
  while (idx < script.length && isWhitespaceChar(script.charCodeAt(idx))) idx++;
  return idx;
}

function matchWordBackwards(script: string, idx: number, word: string): number {
  const start = idx - word.length + 1;
  if (start < 0 || !script.startsWith(word, start)) return -2;
  return start - 1;
}

function hasValidFlightPrefix(script: string, position: number): boolean {
  let idx = skipWsBackwards(script, position - 1);
  if (idx < 0 || script[idx] !== ",") return false;
  idx = skipWsBackwards(script, idx - 1);
  if (idx < 0 || script[idx] !== "1") return false;
  idx = skipWsBackwards(script, idx - 1);
  if (idx < 0 || script[idx] !== "[") return false;
  idx = skipWsBackwards(script, idx - 1);
  if (idx < 0 || script[idx] !== "(") return false;
  idx = skipWsBackwards(script, idx - 1);
  idx = matchWordBackwards(script, idx, "push");
  if (idx === -2) return false;
  idx = skipWsBackwards(script, idx);
  if (idx < 0 || script[idx] !== ".") return false;
  idx = skipWsBackwards(script, idx - 1);
  let nextIdx: number;
  if (script[idx] === ")") {
    const start = script.lastIndexOf("(", idx);
    if (
      start < 0 ||
      !/^\(\s*(self|window|globalThis)\s*\.\s*__next_f\s*=\s*\1\s*\.\s*__next_f\s*\|\|\s*\[\s*\]\s*\)$/.test(
        script.slice(start, idx + 1),
      )
    )
      return false;
    nextIdx = start - 1;
  } else {
    idx = matchWordBackwards(script, idx, "__next_f");
    if (idx === -2) return false;
    idx = skipWsBackwards(script, idx);
    if (idx < 0 || script[idx] !== ".") return false;
    idx = skipWsBackwards(script, idx - 1);
    nextIdx = matchWordBackwards(script, idx, "globalThis");
    if (nextIdx === -2) nextIdx = matchWordBackwards(script, idx, "window");
    if (nextIdx === -2) nextIdx = matchWordBackwards(script, idx, "self");
    if (nextIdx === -2) return false;
  }
  let crossedNewline = false;
  while (nextIdx >= 0 && isWhitespaceChar(script.charCodeAt(nextIdx))) {
    const ch = script[nextIdx];
    if (ch === "\r" || ch === "\n") crossedNewline = true;
    nextIdx--;
  }
  if (nextIdx < 0 || crossedNewline) return true;
  const boundary = script[nextIdx];
  return boundary === ";" || boundary === "," || boundary === "{" || boundary === "}";
}

export function recoverFlightNewlineScript(script: string, error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.message.includes("Unterminated string constant") || !isRecord(error))
    return undefined;
  const position = error.pos;
  if (typeof position !== "number" || !Number.isInteger(position) || position < 0 || position >= script.length)
    return undefined;
  const quote = script[position];
  if (quote !== "'" && quote !== '"') return undefined;
  if (!hasValidFlightPrefix(script, position)) return undefined;
  const newlines: number[] = [];
  let closing = -1;
  for (let index = position + 1; index < script.length; index++) {
    const character = script[index];
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === quote) {
      closing = index;
      break;
    }
    if (character === "\r" || character === "\n") newlines.push(index);
  }
  if (closing < 0 || !newlines.length) return undefined;
  // Check exact suffix: ^\s*\]\s*\)\s*(?:;|\s|$)
  let afterParen = skipWsForward(script, closing + 1);
  if (afterParen >= script.length || script[afterParen] !== "]") return undefined;
  afterParen = skipWsForward(script, afterParen + 1);
  if (afterParen >= script.length || script[afterParen] !== ")") return undefined;
  const postParenIdx = afterParen + 1;
  if (
    postParenIdx < script.length &&
    script[postParenIdx] !== ";" &&
    script[postParenIdx] !== "," &&
    !isWhitespaceChar(script.charCodeAt(postParenIdx))
  ) {
    return undefined;
  }
  const parts: string[] = [];
  let last = 0;
  for (const nlPos of newlines) {
    parts.push(script.slice(last, nlPos), script[nlPos] === "\r" ? "\\r" : "\\n");
    last = nlPos + 1;
  }
  parts.push(script.slice(last));
  return parts.join("");
}

export function parseFlightRecords(
  scripts: Array<{ text: string; path: string; type?: string }>,
  context: PageContext,
  parsedScripts: Map<string, ScriptParseResult>,
  recoveredPrograms: Map<string, AstNode>,
): FlightOutput[] {
  const chunks: Array<{ text: string; path: string }> = [];
  for (const script of scripts) {
    const parsed = parsedScripts.get(script.path);
    const program = recoveredPrograms.get(script.path) ?? (parsed && !("error" in parsed) ? parsed.program : undefined);
    if (!program) continue;
    try {
      const pending: AstNode[] = [program];
      const found: Array<{ start: number; text: string; path: string }> = [];
      let visitedNodes = 0;
      while (pending.length && ++visitedNodes <= context.limits.maxDecodeNodes) {
        const node = pending.pop()!;
        if (node.type === "CallExpression" && isFlightPush(node.callee as AstNode)) {
          const tuple = (node.arguments as AstNode[])[0];
          if (tuple?.type === "ArrayExpression") {
            const elements = tuple.elements as AstNode[];
            const payload = elements[1] as AstNode | undefined;
            const value =
              payload?.type === "Literal" && typeof payload.value === "string"
                ? payload.value
                : payload?.type === "TemplateLiteral" && (payload.expressions as AstNode[]).length === 0
                  ? ((payload.quasis as AstNode[])[0]?.value as { cooked?: unknown } | undefined)?.cooked
                  : undefined;
            if (elements[0]?.type === "Literal" && elements[0].value === 1 && typeof value === "string") {
              found.push({ start: typeof node.start === "number" ? node.start : 0, text: value, path: script.path });
            }
          }
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) {
            for (const child of value) if (isAstNode(child)) pending.push(child);
          } else if (isAstNode(value)) pending.push(value);
        }
      }
      if (pending.length) context.issues.push({ sourcePath: script.path, message: "Flight script AST limit exceeded" });
      found.sort((left, right) => left.start - right.start);
      chunks.push(...found.map(({ text, path }) => ({ text, path })));
    } catch {
      context.issues.push({ sourcePath: script.path, message: "Malformed Flight script" });
    }
  }
  const records: Array<{ id: string; value: unknown; path: string; isText?: boolean }> = [];
  let chunkOffset = 0;
  const ranges = chunks.map((chunk) => {
    const range = { start: chunkOffset, end: chunkOffset + chunk.text.length, path: chunk.path };
    chunkOffset = range.end;
    return range;
  });
  const stream = chunks.map((chunk) => chunk.text).join("");
  let rangeIndex = 0;
  const sourcePathAt = (offset: number): string => {
    while (rangeIndex > 0 && offset < ranges[rangeIndex - 1]!.end) {
      rangeIndex--;
    }
    while (rangeIndex < ranges.length && offset >= ranges[rangeIndex]!.end) {
      rangeIndex++;
    }
    const range = ranges[rangeIndex];
    return range && offset >= range.start && offset < range.end ? range.path : "script";
  };

  const truncatedIds = new Set<string>();
  let currentId: string | undefined;
  let currentPayload = "";
  let currentSourcePath = "script";
  let currentNextLinePos = -1;
  let currentLineCount = 0;
  let jsonMode: "none" | "container" | "string" = "none";
  let jsonDepth = 0;
  let inJsonString = false;
  let jsonEscaped = false;
  let jsonComplete = false;
  let recoveryRewinds = 0;
  let recoveryLimitReported = false;
  const MAX_RECOVERY_REWINDS = 32;

  const resetJsonState = () => {
    jsonMode = "none";
    jsonDepth = 0;
    inJsonString = false;
    jsonEscaped = false;
    jsonComplete = false;
  };

  const advanceJsonState = (chunk: string) => {
    if (jsonMode === "none" || jsonComplete) return;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (inJsonString) {
        if (jsonEscaped) {
          jsonEscaped = false;
        } else if (ch === "\\") {
          jsonEscaped = true;
        } else if (ch === '"') {
          inJsonString = false;
          if (jsonMode === "string" && jsonDepth === 0) {
            jsonComplete = true;
            return;
          }
        }
        continue;
      }
      if (ch === '"') {
        inJsonString = true;
        continue;
      }
      if (jsonMode === "container") {
        if (ch === "{" || ch === "[") {
          jsonDepth++;
        } else if (ch === "}" || ch === "]") {
          if (jsonDepth > 0) jsonDepth--;
          if (jsonDepth === 0) {
            jsonComplete = true;
            return;
          }
        }
      }
    }
  };

  const startJsonTracking = (payload: string) => {
    resetJsonState();
    const trimmed = payload.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      jsonMode = "container";
      advanceJsonState(trimmed);
    } else if (trimmed.startsWith('"')) {
      jsonMode = "string";
      advanceJsonState(trimmed);
    }
  };

  const FLIGHT_ROW_TOKEN = /^(?:[{["]|(?:I\[|HL\[|T[0-9a-f]+,|E\{|D\{)|(?:null|true|false)$)/;
  const T_HEADER_RE = /([0-9a-f]+):T([0-9a-f]+),/iy;

  const findRecoveryLinePos = (startPos: number, endPos: number): number => {
    let cursor = startPos;
    while (cursor < endPos) {
      const lineNl = stream.indexOf("\n", cursor);
      const lineEnd = lineNl === -1 || lineNl > endPos ? endPos : lineNl;
      T_HEADER_RE.lastIndex = cursor;
      if (T_HEADER_RE.test(stream)) return cursor;
      const lineRaw = stream.slice(cursor, lineEnd);
      const line = lineRaw.endsWith("\r") ? lineRaw.slice(0, -1) : lineRaw;
      const rowMatch = /^([0-9a-f]+):(.*)$/i.exec(line);
      if (rowMatch && FLIGHT_ROW_TOKEN.test(rowMatch[2]!)) return cursor;
      if (lineNl === -1 || lineNl >= endPos) break;
      cursor = lineNl + 1;
    }
    return -1;
  };

  const pushRecord = (record: { id: string; value: unknown; path: string; isText?: boolean }, sourcePath: string) => {
    if (records.length >= context.limits.maxDecodeNodes) {
      context.issues.push({ sourcePath, message: "Flight record limit exceeded" });
      return;
    }
    truncatedIds.delete(record.id);
    records.push(record);
  };

  const flushRecord = (recordEndPos: number): number | undefined => {
    let rewindPos: number | undefined;
    if (currentId && currentPayload) {
      if (records.length >= context.limits.maxDecodeNodes) {
        context.issues.push({ sourcePath: currentSourcePath, message: "Flight record limit exceeded" });
      } else {
        try {
          const parsedValue = JSON.parse(currentPayload);
          truncatedIds.delete(currentId);
          records.push({
            id: currentId,
            value: parsedValue,
            path: `${currentSourcePath}#flight:${currentId}`,
          });
        } catch {
          truncatedIds.add(currentId);
          if (jsonMode !== "none" && (!jsonComplete || currentLineCount > 1)) {
            context.issues.push({ sourcePath: currentSourcePath, message: "Malformed Flight record" });
            if (currentNextLinePos >= 0 && currentNextLinePos < recordEndPos) {
              const nextRowPos = findRecoveryLinePos(currentNextLinePos, recordEndPos);
              if (nextRowPos >= 0) {
                if (recoveryRewinds < MAX_RECOVERY_REWINDS) {
                  recoveryRewinds++;
                  rewindPos = nextRowPos;
                } else if (!recoveryLimitReported) {
                  recoveryLimitReported = true;
                  context.issues.push({ sourcePath: currentSourcePath, message: "Flight recovery limit exceeded" });
                }
              }
            }
          }
        }
      }
    }
    currentId = undefined;
    currentPayload = "";
    currentNextLinePos = -1;
    currentLineCount = 0;
    resetJsonState();
    return rewindPos;
  };

  let pos = 0;
  while (pos < stream.length) {
    const sourcePath = sourcePathAt(pos);
    if (!inJsonString) {
      T_HEADER_RE.lastIndex = pos;
      const textMatch = T_HEADER_RE.exec(stream);
      if (textMatch) {
        const rewindPos = flushRecord(pos);
        if (rewindPos !== undefined) {
          pos = rewindPos;
          continue;
        }
        const id = textMatch[1]!.toLowerCase();
        const byteLen = Number.parseInt(textMatch[2]!, 16);
        const payloadStart = pos + textMatch[0].length;
        let cursor = payloadStart;
        let bytes = 0;
        while (cursor < stream.length && bytes < byteLen) {
          const cp = stream.codePointAt(cursor)!;
          const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
          const codeUnits = cp > 0xffff ? 2 : 1;
          if (bytes + charBytes > byteLen) break;
          bytes += charBytes;
          cursor += codeUnits;
        }
        if (bytes < byteLen) {
          truncatedIds.add(id);
          context.issues.push({ sourcePath, message: "Truncated Flight text chunk" });
        } else {
          const textValue = stream.slice(payloadStart, cursor);
          pushRecord({ id, value: textValue, path: `${sourcePath}#flight:${id}`, isText: true }, sourcePath);
        }
        pos = cursor;
        if (pos < stream.length && stream[pos] === "\r" && stream[pos + 1] === "\n") {
          pos += 2;
        } else if (pos < stream.length && stream[pos] === "\n") {
          pos += 1;
        }
        if (pos >= stream.length && currentId !== undefined) {
          const endRewind = flushRecord(stream.length);
          if (endRewind !== undefined) pos = endRewind;
        }
        continue;
      }
    }

    const nl = stream.indexOf("\n", pos);
    const lineEnd = nl === -1 ? stream.length : nl;
    const lineRaw = stream.slice(pos, lineEnd);
    const row = lineRaw.endsWith("\r") ? lineRaw.slice(0, -1) : lineRaw;
    const match = /^([0-9a-f]+):(.*)$/i.exec(row);
    const isUnclosedJson = jsonMode !== "none" && !jsonComplete;
    const startsNewRecord = match !== null && (!isUnclosedJson || (!inJsonString && FLIGHT_ROW_TOKEN.test(match[2]!)));
    if (startsNewRecord && match) {
      const rewindPos = flushRecord(pos);
      if (rewindPos !== undefined) {
        pos = rewindPos;
        continue;
      }
      currentId = match[1]!.toLowerCase();
      currentPayload = match[2]!;
      currentSourcePath = sourcePath;
      currentNextLinePos = nl === -1 ? stream.length : nl + 1;
      currentLineCount = 1;
      startJsonTracking(currentPayload);
    } else if (currentId !== undefined && (row.length > 0 || isUnclosedJson)) {
      currentLineCount++;
      const sep = inJsonString ? "\\n" : "\n";
      currentPayload += `${sep}${row}`;
      advanceJsonState(sep);
      advanceJsonState(row);
    }
    pos = nl === -1 ? stream.length : nl + 1;
    if (pos >= stream.length && currentId !== undefined) {
      const rewindPos = flushRecord(stream.length);
      if (rewindPos !== undefined) pos = rewindPos;
    }
  }

  const recordsById = new Map(
    records.filter((record) => !truncatedIds.has(record.id)).map((record) => [record.id, record]),
  );
  const uniqueRecords = Array.from(recordsById.values());
  const referenced = new Set<string>();
  const referenceCounts = new Map<string, number>();
  const recordRefs = new Map<string, Set<string>>();
  let scanNodes = 0;
  let scanOverflow = false;
  const incompleteScans = new Set<string>();
  const scan = uniqueRecords
    .filter((record) => !record.isText)
    .map((record) => ({ value: record.value, id: record.id }));
  const enqueue = (value: unknown, id: string) => {
    if (scanNodes + scan.length < context.limits.maxDecodeNodes) scan.push({ value, id });
    else {
      scanOverflow = true;
      incompleteScans.add(id);
    }
  };
  while (scan.length && scanNodes < context.limits.maxDecodeNodes) {
    scanNodes++;
    const { value, id } = scan.pop()!;
    if (typeof value === "string") {
      const ref = /^\$[L@]?([0-9a-f]+)$/i.exec(value);
      if (ref) {
        const target = ref[1]!.toLowerCase();
        referenced.add(target);
        referenceCounts.set(target, (referenceCounts.get(target) ?? 0) + 1);
        let refs = recordRefs.get(id);
        if (!refs) {
          refs = new Set();
          recordRefs.set(id, refs);
        }
        refs.add(target);
      }
    } else if (Array.isArray(value)) {
      for (const child of value) enqueue(child, id);
    } else if (isRecord(value)) {
      for (const child of Object.values(value)) enqueue(child, id);
    }
  }
  if (scan.length || scanOverflow) {
    for (const { id } of scan) incompleteScans.add(id);
    context.issues.push({ sourcePath: scripts[0]?.path ?? "script", message: "Flight reference scan limit exceeded" });
  }

  // A fully scanned subgraph with no cycles cannot reach any active ancestor:
  // such a path, together with the path from that ancestor, would form a cycle.
  // Mark incomplete scans and their predecessors unsafe, independently of other records.
  const unsafe = new Set(incompleteScans);
  const predecessors = new Map<string, Set<string>>();
  const remaining = new Map<string, number>();
  for (const record of uniqueRecords) {
    const refs = [...(recordRefs.get(record.id) ?? [])].filter((id) => recordsById.has(id));
    remaining.set(record.id, refs.length);
    for (const ref of refs) {
      let parents = predecessors.get(ref);
      if (!parents) {
        parents = new Set();
        predecessors.set(ref, parents);
      }
      parents.add(record.id);
    }
  }
  const queue = [...remaining].filter(([, count]) => count === 0).map(([id]) => id);
  for (let index = 0; index < queue.length; index++) {
    for (const parent of predecessors.get(queue[index]!) ?? []) {
      const count = remaining.get(parent)! - 1;
      remaining.set(parent, count);
      if (count === 0) queue.push(parent);
    }
  }
  for (const [id, count] of remaining) if (count > 0) unsafe.add(id);
  const unsafeQueue = [...unsafe];
  for (let index = 0; index < unsafeQueue.length; index++) {
    for (const parent of predecessors.get(unsafeQueue[index]!) ?? []) {
      if (!unsafe.has(parent)) {
        unsafe.add(parent);
        unsafeQueue.push(parent);
      }
    }
  }

  const origins = new WeakMap<object, string>();
  const memo = new Map<string, { value: unknown; height: number }>();
  const contextualMemo = new Map<
    string,
    { value: unknown; height: number; frontier: Map<string, unknown>; dependencies: Set<string> }
  >();
  const partial = new Map<string, Map<number, unknown>>();
  const contextualPartial = new Map<
    string,
    Map<number, { value: unknown; frontier: Map<string, unknown>; dependencies: Set<string> }>
  >();
  let depthTruncations = 0;
  let peakDepth = 0;
  let incomplete = 0;
  const active = new Map<string, unknown>();
  const resolving = new Set<string>();
  // Each record tracks only the active ancestors its output refers to.
  const dependencies: Array<Set<string>> = [];
  let nodes = 0;
  let limited = false;
  function exhausted(): boolean {
    if (nodes < context.limits.maxDecodeNodes) return false;
    limited = true;
    incomplete++;
    return true;
  }
  function resolveRecord(id: string, depth: number): unknown {
    const normalizedId = id.toLowerCase();
    if (resolving.has(normalizedId)) {
      dependencies[dependencies.length - 1]?.add(normalizedId);
      return active.get(normalizedId);
    }
    if (depth > context.limits.maxDecodeDepth) {
      nodes++;
      limited = true;
      if (nodes > context.limits.maxDecodeNodes) incomplete++;
      else depthTruncations++;
      peakDepth = Math.max(peakDepth, depth);
      return undefined;
    }
    // The graph walk stops at active records, whose identity affects the result.
    // An incomplete reference scan cannot establish a safe cache key.
    const shared = (referenceCounts.get(normalizedId) ?? 0) > 1;
    const frontier = (): Map<string, unknown> | undefined => {
      if (scan.length || scanOverflow) return undefined;
      const found = new Map<string, unknown>();
      const seen = new Set<string>();
      const pending = [normalizedId];
      while (pending.length) {
        if (exhausted()) return undefined;
        nodes++;
        const current = pending.pop()!;
        if (resolving.has(current)) {
          found.set(current, active.get(current));
          continue;
        }
        if (seen.has(current)) continue;
        seen.add(current);
        for (const ref of recordRefs.get(current) ?? []) if (unsafe.has(ref)) pending.push(ref);
      }
      return found;
    };
    const safe = !unsafe.has(normalizedId);
    const currentFrontier = shared && !safe ? frontier() : undefined;
    const contextual = contextualMemo.get(normalizedId);
    if (
      contextual &&
      currentFrontier &&
      depth + contextual.height <= context.limits.maxDecodeDepth &&
      contextual.frontier.size === currentFrontier.size &&
      [...currentFrontier].every(([id, value]) => contextual.frontier.has(id) && contextual.frontier.get(id) === value)
    ) {
      peakDepth = Math.max(peakDepth, depth + contextual.height);
      for (const dependency of contextual.dependencies) dependencies[dependencies.length - 1]?.add(dependency);
      return contextual.value;
    }
    const truncated = contextualPartial.get(normalizedId)?.get(depth);
    if (
      truncated &&
      currentFrontier &&
      truncated.frontier.size === currentFrontier.size &&
      [...currentFrontier].every(([id, value]) => truncated.frontier.has(id) && truncated.frontier.get(id) === value)
    ) {
      depthTruncations++;
      peakDepth = Math.max(peakDepth, context.limits.maxDecodeDepth + 1);
      for (const dependency of truncated.dependencies) dependencies[dependencies.length - 1]?.add(dependency);
      return truncated.value;
    }
    const partialAtDepth = safe ? partial.get(normalizedId) : undefined;
    if (partialAtDepth?.has(depth)) {
      depthTruncations++;
      peakDepth = Math.max(peakDepth, context.limits.maxDecodeDepth + 1);
      return partialAtDepth.get(depth);
    }
    const cached = safe ? memo.get(normalizedId) : undefined;
    if (cached && depth + cached.height <= context.limits.maxDecodeDepth) {
      peakDepth = Math.max(peakDepth, depth + cached.height);
      return cached.value;
    }
    const recordDependencies = new Set<string>();
    dependencies.push(recordDependencies);
    const previousPeak = peakDepth;
    peakDepth = depth;
    const previousIncomplete = incomplete;
    const previousTruncations = depthTruncations;
    const remember = (value: unknown) => {
      const height = peakDepth - depth;
      peakDepth = Math.max(previousPeak, peakDepth);
      dependencies.pop();
      recordDependencies.delete(normalizedId);
      for (const dependency of recordDependencies) dependencies[dependencies.length - 1]?.add(dependency);
      if (currentFrontier && incomplete === previousIncomplete && depthTruncations === previousTruncations) {
        contextualMemo.set(normalizedId, {
          value,
          height,
          frontier: currentFrontier,
          dependencies: recordDependencies,
        });
      }
      if (currentFrontier && incomplete === previousIncomplete && depthTruncations !== previousTruncations) {
        let entries = contextualPartial.get(normalizedId);
        if (!entries) {
          entries = new Map();
          contextualPartial.set(normalizedId, entries);
        }
        entries.set(depth, { value, frontier: currentFrontier, dependencies: recordDependencies });
      }
      if (safe && incomplete === previousIncomplete && recordDependencies.size === 0) {
        if (depthTruncations === previousTruncations) memo.set(normalizedId, { value, height });
        else {
          let entries = partial.get(normalizedId);
          if (!entries) {
            entries = new Map();
            partial.set(normalizedId, entries);
          }
          entries.set(depth, value);
        }
      }
    };
    const record = recordsById.get(normalizedId);
    if (!record) {
      dependencies.pop();
      peakDepth = Math.max(previousPeak, peakDepth);
      return undefined;
    }
    if (++nodes > context.limits.maxDecodeNodes) {
      limited = true;
      incomplete++;
      dependencies.pop();
      peakDepth = Math.max(previousPeak, peakDepth);
      return undefined;
    }
    if (record.isText) {
      remember(record.value);
      return record.value;
    }
    if (Array.isArray(record.value)) {
      const output: unknown[] = [];
      active.set(normalizedId, output);
      resolving.add(normalizedId);
      origins.set(output, record.path);
      for (let i = 0; i < record.value.length; i++) {
        if (exhausted()) break;
        output.push(resolveValue(record.value[i], `${record.path}[${i}]`, depth + 1));
      }
      resolving.delete(normalizedId);
      active.delete(normalizedId);
      remember(output);
      return output;
    }
    if (isRecord(record.value)) {
      const output: Record<string, unknown> = {};
      active.set(normalizedId, output);
      resolving.add(normalizedId);
      origins.set(output, record.path);
      for (const [key, child] of Object.entries(record.value)) {
        if (exhausted()) break;
        if (key === "__proto__") continue;
        output[key] = resolveValue(child, `${record.path}.${key}`, depth + 1);
      }
      resolving.delete(normalizedId);
      active.delete(normalizedId);
      remember(output);
      return output;
    }
    resolving.add(normalizedId);
    const value = resolveValue(record.value, record.path, depth + 1);
    resolving.delete(normalizedId);
    remember(value);
    return value;
  }
  function resolveValue(value: unknown, path: string, depth: number): unknown {
    peakDepth = Math.max(peakDepth, depth);
    if (++nodes > context.limits.maxDecodeNodes || depth > context.limits.maxDecodeDepth) {
      limited = true;
      if (nodes > context.limits.maxDecodeNodes) incomplete++;
      else depthTruncations++;
      return undefined;
    }
    if (typeof value === "string") {
      const dateMatch = /^\$D(\d{4}-\d{2}-\d{2}T.+)$/.exec(value);
      if (dateMatch) return dateMatch[1];
      const ref = /^\$[L@]?([0-9a-f]+)$/i.exec(value);
      const refId = ref?.[1]?.toLowerCase();
      if (refId) {
        if (recordsById.has(refId)) return resolveRecord(refId, depth + 1);
        return undefined;
      }
      return value;
    }
    if (Array.isArray(value)) {
      const output: unknown[] = [];
      origins.set(output, path);
      for (let i = 0; i < value.length; i++) {
        if (exhausted()) break;
        output.push(resolveValue(value[i], `${path}[${i}]`, depth + 1));
      }
      return output;
    }
    if (isRecord(value)) {
      const output: Record<string, unknown> = {};
      origins.set(output, path);
      for (const [key, child] of Object.entries(value)) {
        if (exhausted()) break;
        if (key === "__proto__") continue;
        output[key] = resolveValue(child, `${path}.${key}`, depth + 1);
      }
      return output;
    }
    return value;
  }
  const roots = uniqueRecords.filter((record) => record.id === "0" || !referenced.has(record.id));
  const output = roots.flatMap((record) => {
    const value = resolveRecord(record.id, 0);
    return value === undefined ? [] : [{ value, path: record.path, origins }];
  });
  if (limited)
    context.issues.push({ sourcePath: scripts[0]?.path ?? "script", message: "Flight decode limit exceeded" });
  return output;
}

function isFlightPush(node: AstNode): boolean {
  if (
    node.type !== "MemberExpression" ||
    node.computed ||
    (node.property as AstNode).type !== "Identifier" ||
    (node.property as AstNode).name !== "push"
  )
    return false;
  return isNextFObject(node.object as AstNode);
}

function isNextFObject(node: AstNode): boolean {
  if (node.type === "AssignmentExpression" || node.type === "LogicalExpression")
    return isNextFObject(node.left as AstNode);
  if (node.type === "SequenceExpression") return (node.expressions as AstNode[]).some(isNextFObject);
  if (
    node.type !== "MemberExpression" ||
    node.computed ||
    (node.property as AstNode).type !== "Identifier" ||
    (node.property as AstNode).name !== "__next_f"
  )
    return false;
  const target = node.object as AstNode;
  return (
    target.type === "Identifier" && (target.name === "self" || target.name === "window" || target.name === "globalThis")
  );
}
