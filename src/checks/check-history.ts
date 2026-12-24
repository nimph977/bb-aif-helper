import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { checkCommandGates } from './check-actions.ts';
import { parseReplyGate } from './gate.ts';
import type { GateResult, Snapshot } from '../model.ts';
import { withoutStartNotice } from '../../lib/handoff-core/seam/start-notice.ts';
import { isCaseInsensitivePathHint, normalizeWorkspaceDir } from '../workspace/workspace-path.ts';

export type ChatCheck = { seq: number; at: string; target: string; result: GateResult; inputFingerprint?: string; observedAt?: string };
export type HistoryRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
const normalize = (value: string) => value.replace(/\\/g, '/').replace(/^@/, '').replace(/^\.\//, '');

const EXPLICIT_PLAN_PATH_RE =
  /(?:^|\/)\.ai-factory\/(?:plans\/.*\.md|PLAN\.md|FIX_PLAN\.md)$|(?:^|\/)\.(?:bb\/aif-helper|bb-aif-helper)\/plans\/.*\.md$|(?:^|\/)openspec\/changes\/.*\/(?:tasks|proposal)\.md$/i;
const MARKDOWN_FILE_RE = /\.md$/i;
const COMMAND_FLAG_RE = /^(?:\+[a-z0-9][\w-]*|--?[a-z0-9][\w-]*)$/i;

function extractRawEnvSwitchPath(row: HistoryRow): string | null {
  if (row.type !== 'client/turn/requested') return null;
  const data = row.data as {
    systemMessageKind?: string | null;
    systemMessageSubject?: { kind?: string; path?: string } | null;
  };
  if (data.systemMessageKind !== 'environment-directory-updated') return null;
  const rawPath = data.systemMessageSubject?.kind === 'directory' ? data.systemMessageSubject.path : null;
  return typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : '';
}

/**
 * Filters thread history rows to the active checkout directory across `environment-directory-updated`
 * boundaries using canonical `normalizeWorkspaceDir` (handles macOS `/private/tmp` vs `/tmp` and
 * host-aware case-insensitive aliases) so gate results from a previous directory never contaminate a new one (R20-05 / R21-03 / R22-05).
 */
export function scopeRowsToActiveCheckout(
  rows: HistoryRow[],
  activeRoot?: string,
  options?: { caseInsensitive?: boolean; initialRoot?: string },
): HistoryRow[] {
  const sorted = withoutStartNotice(rows).sort((a, b) => a.seq - b.seq);
  const rawBoundaries: Array<{ index: number; rawPath: string }> = [];
  for (let i = 0; i < sorted.length; i++) {
    const rawDir = extractRawEnvSwitchPath(sorted[i]!);
    if (rawDir !== null) rawBoundaries.push({ index: i, rawPath: rawDir });
  }
  const effectiveCaseInsensitive =
    options?.caseInsensitive !== undefined
      ? options.caseInsensitive
      : (activeRoot && isCaseInsensitivePathHint(activeRoot)) ||
          (options?.initialRoot && isCaseInsensitivePathHint(options.initialRoot)) ||
          rawBoundaries.some(b => b.rawPath && isCaseInsensitivePathHint(b.rawPath))
        ? true
        : undefined;
  if (rawBoundaries.length === 0) {
    if (activeRoot && options?.initialRoot !== undefined) {
      const activeNorm = normalizeWorkspaceDir(activeRoot, effectiveCaseInsensitive);
      const initialNorm = options.initialRoot
        ? normalizeWorkspaceDir(options.initialRoot, effectiveCaseInsensitive)
        : '';
      if (activeNorm && (!initialNorm || initialNorm !== activeNorm)) return [];
    }
    return sorted;
  }
  const boundaries = rawBoundaries.map(b => ({
    index: b.index,
    path: b.rawPath ? normalizeWorkspaceDir(b.rawPath, effectiveCaseInsensitive) : '',
  }));
  const last = boundaries[boundaries.length - 1]!;
  const activeNorm = activeRoot ? normalizeWorkspaceDir(activeRoot, effectiveCaseInsensitive) : '';
  if (!activeNorm) {
    return sorted.slice(last.index + 1);
  }
  if (!last.path) {
    return [];
  }

  const firstBoundary = boundaries[0]!;
  const includePreFirstBoundary =
    options?.initialRoot !== undefined
      ? Boolean(options.initialRoot) &&
        normalizeWorkspaceDir(options.initialRoot, effectiveCaseInsensitive) === activeNorm
      : boundaries.length === 1 && Boolean(firstBoundary.path) && firstBoundary.path !== activeNorm;

  const matchingBoundaries: Array<{ boundaryRow: HistoryRow; rows: HistoryRow[] }> = [];
  for (let b = 0; b < boundaries.length; b++) {
    const boundary = boundaries[b]!;
    if (boundary.path !== activeNorm) continue;
    const start = boundary.index + 1;
    const end = b + 1 < boundaries.length ? boundaries[b + 1]!.index : sorted.length;
    matchingBoundaries.push({
      boundaryRow: sorted[boundary.index]!,
      rows: sorted.slice(start, end),
    });
  }

  const kept: HistoryRow[] = [];
  if (includePreFirstBoundary) {
    kept.push(...sorted.slice(0, firstBoundary.index));
  }
  const includeBoundaryMarkers = includePreFirstBoundary || matchingBoundaries.length > 1;
  for (const seg of matchingBoundaries) {
    if (includeBoundaryMarkers) {
      kept.push(seg.boundaryRow);
    }
    kept.push(...seg.rows);
  }
  return kept;
}

function scopeRowsToLatestActiveSegment(
  sorted: HistoryRow[],
  activeRoot?: string,
  options?: { caseInsensitive?: boolean; initialRoot?: string },
): HistoryRow[] {
  const rawBoundaries: Array<{ index: number; rawPath: string }> = [];
  for (let i = 0; i < sorted.length; i++) {
    const rawDir = extractRawEnvSwitchPath(sorted[i]!);
    if (rawDir !== null) rawBoundaries.push({ index: i, rawPath: rawDir });
  }
  const effectiveCaseInsensitive =
    options?.caseInsensitive !== undefined
      ? options.caseInsensitive
      : (activeRoot && isCaseInsensitivePathHint(activeRoot)) ||
          (options?.initialRoot && isCaseInsensitivePathHint(options.initialRoot)) ||
          rawBoundaries.some(b => b.rawPath && isCaseInsensitivePathHint(b.rawPath))
        ? true
        : undefined;
  if (rawBoundaries.length === 0) {
    if (activeRoot && options?.initialRoot !== undefined) {
      const activeNorm = normalizeWorkspaceDir(activeRoot, effectiveCaseInsensitive);
      const initialNorm = options.initialRoot
        ? normalizeWorkspaceDir(options.initialRoot, effectiveCaseInsensitive)
        : '';
      if (activeNorm && (!initialNorm || initialNorm !== activeNorm)) return [];
    }
    return sorted;
  }
  const lastRaw = rawBoundaries[rawBoundaries.length - 1]!;
  const lastPath = lastRaw.rawPath ? normalizeWorkspaceDir(lastRaw.rawPath, effectiveCaseInsensitive) : '';
  const activeNorm = activeRoot ? normalizeWorkspaceDir(activeRoot, effectiveCaseInsensitive) : '';
  if (!activeNorm) {
    return sorted.slice(lastRaw.index + 1);
  }
  if (!lastPath || lastPath !== activeNorm) {
    return [];
  }
  return sorted.slice(lastRaw.index + 1);
}

function parseCheckCommandArgs(text: string): { gate: GateResult['gate']; positional: string[] } | null {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const match = /^[ \t]*[/$](aif(?:-[a-z0-9]+)*)(?:[ \t]+(.*))?$/.exec(firstLine);
  if (!match) return null;
  const gate = checkCommandGates[match[1]];
  if (!gate) return null;
  const rawRest = (match[2] ?? '').trim();
  if (!rawRest) return { gate, positional: [] };
  const tokens: string[] = [];
  const tokenRe = /@?"([^"\r\n]+)"|@?'([^'\r\n]+)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(rawRest)) !== null) {
    const token = m[1] ?? m[2] ?? m[3] ?? '';
    if (!token || COMMAND_FLAG_RE.test(token)) continue;
    tokens.push(token);
  }
  return { gate, positional: tokens };
}

function namesOtherMarkdownFile(affectedFiles: readonly string[], singleCandidatePath: string): boolean {
  return affectedFiles.some(file => {
    const normalized = normalize(file);
    return MARKDOWN_FILE_RE.test(normalized) && normalized !== singleCandidatePath;
  });
}

function evaluateRequestRow(
  text: string,
  plans: ReadonlyArray<{ path: string; kind: string }>,
  paths: readonly string[],
) {
  const quotedSpanRe = /(?<![\w])@?"@?([^"\r\n]+)"|(?<![\w])@?'@?([^'\r\n]+)'(?!\w)/g;
  const quotedSpans: string[] = [];
  let qm: RegExpExecArray | null;
  while ((qm = quotedSpanRe.exec(text)) !== null) {
    const span = (qm[1] ?? qm[2] ?? '').trim();
    if (span) quotedSpans.push(span);
  }
  const unquotedText = text.replace(quotedSpanRe, ' ');
  const tokens = new Set([
    ...quotedSpans.map(normalize),
    ...(unquotedText.match(/(?:\.?[\w.-]+\/)+[\w.-]+/g) ?? []).map(normalize),
  ]);
  const requested = paths.filter(path => tokens.has(path));
  const parsedCmd = parseCheckCommandArgs(text);
  let changeRequest: { gate: GateResult['gate']; paths: string[] } | undefined;
  let namesOtherPlan = false;
  // R22-02: Always inspect all explicit plan paths and command positional arguments even when
  // one candidate plan already matched, so a multi-plan prompt (`demo.md another.md`) is treated
  // as ambiguous instead of binding to the sole available candidate.
  const quotedPlanLikeSpans = quotedSpans.filter(span => {
    const norm = normalize(span);
    return EXPLICIT_PLAN_PATH_RE.test(norm) || MARKDOWN_FILE_RE.test(norm);
  });
  const rawTokens = [
    ...quotedPlanLikeSpans,
    ...(unquotedText.match(/(?:\.?[\w.-]+\/)+[\w.-]+|[\w.-]+\.md/gi) ?? []),
  ];
  const candidateBasenames = new Set(paths.map(p => p.slice(p.lastIndexOf('/') + 1).toLowerCase()));
  const positionalMatches: string[] = [];
  if (parsedCmd && parsedCmd.positional.length > 0) {
    for (const pos of parsedCmd.positional) {
      const arg = normalize(pos);
      const exact = plans.filter(plan => plan.path === arg);
      if (exact.length > 0) {
        positionalMatches.push(...exact.map(plan => plan.path));
        continue;
      }
      // R22-02: Handle an unambiguous short markdown plan filename (e.g. `/aif-review demo.md`)
      // identically in readChatChecks and resolveObservedReplyGateCheck.
      if (MARKDOWN_FILE_RE.test(arg) && !arg.includes('/')) {
        const byBasename = plans.filter(plan => plan.path === arg || plan.path.endsWith(`/${arg}`));
        if (byBasename.length === 1) {
          positionalMatches.push(byBasename[0]!.path);
          continue;
        }
        namesOtherPlan = true;
        break;
      }
      if (!arg.includes('/') && !MARKDOWN_FILE_RE.test(arg)) {
        const openspecMatches = plans.filter(
          plan => plan.kind === 'openspec' && plan.path.endsWith(`/${arg}/tasks.md`),
        );
        if (openspecMatches.length === 1) {
          positionalMatches.push(openspecMatches[0]!.path);
          continue;
        }
        if (openspecMatches.length > 1) {
          namesOtherPlan = true;
          break;
        }
        const classicMatches = plans.filter(
          plan =>
            plan.kind === 'classic' &&
            (plan.path === `${arg}.md` ||
              plan.path.endsWith(`/${arg}.md`) ||
              plan.path.endsWith(`/${arg}/index.md`)),
        );
        if (classicMatches.length === 1) {
          positionalMatches.push(classicMatches[0]!.path);
          continue;
        }
        if (classicMatches.length > 1) {
          namesOtherPlan = true;
          break;
        }
        const slugMatches = plans.filter(
          plan =>
            (plan.kind === 'full' || plan.kind === 'ultra' || plan.kind === 'basic') &&
            (plan.path === `${arg}.md` ||
              plan.path.endsWith(`/${arg}.md`) ||
              plan.path.endsWith(`/${arg}/index.md`)),
        );
        if (slugMatches.length === 1) {
          positionalMatches.push(slugMatches[0]!.path);
          continue;
        }
      }
      namesOtherPlan = true;
      break;
    }
  }
  if (!namesOtherPlan && parsedCmd && positionalMatches.length > 0) {
    changeRequest = { gate: parsedCmd.gate, paths: [...new Set(positionalMatches)] };
  }
  if (!namesOtherPlan) {
    for (const raw of rawTokens) {
      const norm = normalize(raw);
      if (paths.includes(norm)) continue;
      if (EXPLICIT_PLAN_PATH_RE.test(norm)) {
        namesOtherPlan = true;
        break;
      }
      if (
        requested.length === 0 &&
        !(changeRequest && changeRequest.paths.length > 0) &&
        MARKDOWN_FILE_RE.test(norm) &&
        !candidateBasenames.has(norm.toLowerCase())
      ) {
        namesOtherPlan = true;
        break;
      }
    }
  }
  if (namesOtherPlan) {
    return {
      requested: [] as string[],
      changeRequest: undefined,
      requestedOtherPlan: true,
      ownNoArgCommandGate: null as GateResult['gate'] | null,
    };
  }
  // An explicit flag-only/no-arg check command (e.g. `/aif-review +check`) scopes to the sole candidate plan (R21-01).
  const ownNoArgCommandGate: GateResult['gate'] | null =
    parsedCmd &&
    parsedCmd.positional.length === 0 &&
    requested.length === 0 &&
    !namesOtherPlan &&
    paths.length === 1
      ? parsedCmd.gate
      : null;
  return { requested, changeRequest, requestedOtherPlan: false, ownNoArgCommandGate };
}

// Scope comes from a canonical path, an explicit check command naming an OpenSpec change or unique short plan name,
// or an explicit no-arg/flag-only check command (e.g. `/aif-review +check`) when there is a single candidate plan.
export function readChatChecks(
  rows: HistoryRow[],
  candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[],
  options?: { activeRoot?: string; caseInsensitive?: boolean; initialRoot?: string },
): ChatCheck[] {
  const plans = candidates.map(candidate => ({ path: normalize(candidate.path), kind: candidate.kind }));
  const paths = plans.map(plan => plan.path);
  let requested: string[] = [];
  let changeRequest: { gate: GateResult['gate']; paths: string[] } | undefined;
  let ownNoArgCommandGate: GateResult['gate'] | null = null;
  const results: ChatCheck[] = [];
  for (const row of scopeRowsToActiveCheckout(rows, options?.activeRoot, {
    caseInsensitive: options?.caseInsensitive,
    initialRoot: options?.initialRoot,
  })) {
    if (row.type === 'client/turn/requested') {
      if (extractRawEnvSwitchPath(row) !== null) {
        requested = [];
        changeRequest = undefined;
        ownNoArgCommandGate = null;
        continue;
      }
      const text = (row.data.input ?? []).filter(i => i.type === 'text').map(i => i.text).join('\n');
      const evaluated = evaluateRequestRow(text, plans, paths);
      requested = evaluated.requested;
      changeRequest = evaluated.changeRequest;
      ownNoArgCommandGate = evaluated.ownNoArgCommandGate;
    } else if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
      const { gate, error } = parseReplyGate(row.data.item.text);
      if (!gate || error) continue;
      const direct = gate.affected_files.map(normalize).filter(file => paths.includes(file));
      // An explicitly different plan must not inherit the preceding launch's scope.
      if (!direct.length && gate.affected_files.some(file => EXPLICIT_PLAN_PATH_RE.test(normalize(file)))) continue;
      let targets = direct.length
        ? direct
        : [...new Set([...requested, ...(changeRequest?.gate === gate.gate ? changeRequest.paths : [])])];
      if (
        targets.length === 0 &&
        ownNoArgCommandGate === gate.gate &&
        paths.length === 1 &&
        !namesOtherMarkdownFile(gate.affected_files, paths[0]!)
      ) {
        targets = [paths[0]!];
      }
      if (targets.length !== 1) continue;
      results.push({ seq: row.seq, at: new Date(row.createdAt).toISOString(), target: targets[0], result: gate });
    }
  }
  return results;
}

/**
 * Attributes a gate observed via `threads.output` using the exact same target-scoping rules
 * as `readChatChecks`: never assigns another plan's gate to the selected plan, never lets a
 * post-reply request re-attribute an earlier reply (R21-02), never attributes stale pre-switch
 * output into a newly switched directory (R21-04), and uses a half-step sequence
 * (`Math.floor(maxKnownSeq) + 0.5`) so any real subsequent event cleanly supersedes it.
 */
export function resolveObservedReplyGateCheck(
  rows: HistoryRow[],
  candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[],
  observedGate: GateResult,
  maxKnownSeq: number,
  options?: {
    allowSingleCandidateFallback?: boolean;
    activeRoot?: string;
    caseInsensitive?: boolean;
    initialRoot?: string;
    maxPreOutputRequestSeq?: number;
  },
): ChatCheck | null {
  const plans = candidates.map(candidate => ({ path: normalize(candidate.path), kind: candidate.kind }));
  const paths = plans.map(plan => plan.path);
  if (paths.length === 0) return null;

  const sortedAll = withoutStartNotice(rows).sort((a, b) => a.seq - b.seq);
  const hasEnvSwitchBoundary = sortedAll.some(row => extractRawEnvSwitchPath(row) !== null);
  const scopedRows = scopeRowsToLatestActiveSegment(sortedAll, options?.activeRoot, {
    caseInsensitive: options?.caseInsensitive,
    initialRoot: options?.initialRoot,
  });
  const serializedObserved = JSON.stringify(observedGate);
  const preCap = options?.maxPreOutputRequestSeq;
  const hasPreCap = typeof preCap === 'number' && Number.isFinite(preCap);
  const firstPostCapRequestSeq = hasPreCap
    ? (scopedRows.find(row => row.type === 'client/turn/requested' && row.seq > preCap)?.seq ?? Infinity)
    : Infinity;

  // R21-04 + R22-04: After an `environment-directory-updated` boundary, stale `threads.output` / `lastAssistantText`
  // from the previous directory MUST NOT be attributed to the new directory before any pre-output turn runs there.
  if (hasEnvSwitchBoundary) {
    if (scopedRows.length === 0) return null;
    const hasScopedMatch = scopedRows.some(row => {
      if (hasPreCap && row.seq >= firstPostCapRequestSeq) return false;
      if (row.type !== 'item/completed' || row.data.item.type !== 'agentMessage' || row.data.item.parentToolCallId) return false;
      const parsed = parseReplyGate(row.data.item.text);
      return Boolean(parsed.gate && !parsed.error && JSON.stringify(parsed.gate) === serializedObserved);
    });
    const hasScopedRequest = scopedRows.some(
      row => row.type === 'client/turn/requested' && (!hasPreCap || row.seq <= preCap),
    );
    if (!hasScopedMatch && !hasScopedRequest) return null;
  }

  // R21-02 + R22-03: Bind attribution strictly to the request that produced this reply — never to a
  // newer post-output request, and never by matching an older historical reply with identical JSON
  // that was already superseded by a later assistant message or a later pre-output request.
  let latestEligibleAgentMsg: HistoryRow | null = null;
  for (let i = scopedRows.length - 1; i >= 0; i--) {
    const row = scopedRows[i]!;
    if (hasPreCap && row.seq >= firstPostCapRequestSeq) continue;
    if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
      latestEligibleAgentMsg = row;
      break;
    }
  }
  let matchedReplySeq: number | null = null;
  if (
    latestEligibleAgentMsg &&
    latestEligibleAgentMsg.type === 'item/completed' &&
    latestEligibleAgentMsg.data.item.type === 'agentMessage'
  ) {
    const parsed = parseReplyGate(latestEligibleAgentMsg.data.item.text);
    if (parsed.gate && !parsed.error && JSON.stringify(parsed.gate) === serializedObserved) {
      const hasNewerPreOutputReq =
        hasPreCap &&
        scopedRows.some(
          row =>
            row.type === 'client/turn/requested' &&
            row.seq > latestEligibleAgentMsg!.seq &&
            row.seq <= preCap,
        );
      if (!hasNewerPreOutputReq) {
        matchedReplySeq = latestEligibleAgentMsg.seq;
      }
    }
  }
  // R22-04: Never convert a zero `maxPreOutputRequestSeq` into `Infinity`.
  const requestCeiling =
    matchedReplySeq !== null
      ? Math.min(matchedReplySeq - 1e-9, hasPreCap ? preCap : Infinity)
      : hasPreCap
        ? preCap
        : Infinity;

  let requested: string[] = [];
  let requestedOtherPlan = false;
  let ownNoArgCommandGate: GateResult['gate'] | null = null;
  let changeRequest: { gate: GateResult['gate']; paths: string[] } | undefined;
  for (const row of scopedRows) {
    if (row.type === 'client/turn/requested' && row.seq <= requestCeiling) {
      const text = row.data.input.filter(i => i.type === 'text').map(i => i.text).join('\n');
      const evaluated = evaluateRequestRow(text, plans, paths);
      requested = evaluated.requested;
      changeRequest = evaluated.changeRequest;
      requestedOtherPlan = evaluated.requestedOtherPlan;
      ownNoArgCommandGate = evaluated.ownNoArgCommandGate;
    }
  }
  const direct = observedGate.affected_files.map(normalize).filter(file => paths.includes(file));
  // An explicitly different plan must NEVER be attributed to another candidate plan.
  if (!direct.length && observedGate.affected_files.some(file => EXPLICIT_PLAN_PATH_RE.test(normalize(file)))) {
    return null;
  }
  let targets = direct.length
    ? [...new Set(direct)]
    : [...new Set([...requested, ...(changeRequest?.gate === observedGate.gate ? changeRequest.paths : [])])];
  if (
    targets.length === 0 &&
    ownNoArgCommandGate === observedGate.gate &&
    paths.length === 1 &&
    !namesOtherMarkdownFile(observedGate.affected_files, paths[0]!)
  ) {
    targets = [paths[0]!];
  }
  if (targets.length === 0 && !requestedOtherPlan && options?.allowSingleCandidateFallback && paths.length === 1) {
    // Do not blindly fall back to the single candidate when affected_files names another markdown file/plan.
    if (!namesOtherMarkdownFile(observedGate.affected_files, paths[0]!)) {
      targets = [paths[0]!];
    }
  }
  if (targets.length !== 1) return null;
  const syntheticSeq = Math.floor(Math.max(0, maxKnownSeq)) + 0.5;
  return {
    seq: syntheticSeq,
    at: new Date().toISOString(),
    target: targets[0],
    result: observedGate,
  };
}

export function hasBlockingGateForTarget(records: readonly ChatCheck[], targetPath: string): boolean {
  const normalizedTarget = normalize(targetPath);
  if (!normalizedTarget) return false;
  const latestByGate = new Map<string, ChatCheck>();
  for (const rec of records) {
    if (normalize(rec.target) !== normalizedTarget) continue;
    const prev = latestByGate.get(rec.result.gate);
    if (!prev || rec.seq > prev.seq) latestByGate.set(rec.result.gate, rec);
  }
  return [...latestByGate.values()].some(rec => rec.result.blocking || rec.result.status === 'fail');
}

export function attachChatChecks(snapshot: Snapshot, records: ChatCheck[]) {
  if (!snapshot.target) return;
  for (const check of snapshot.checks) {
    const record = records.filter(r => r.target === normalize(snapshot.target!.path) && r.result.gate === check.id)
      .sort((a, b) => b.seq - a.seq)[0];
    if (record) check.chat = { ...record, freshness: record.inputFingerprint && snapshot.inputsFingerprint
      ? record.inputFingerprint === snapshot.inputsFingerprint ? 'unchanged' : 'changed' : 'unknown' };
  }
}
