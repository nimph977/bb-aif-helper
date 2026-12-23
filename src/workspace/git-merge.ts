import { execFile } from 'node:child_process';
import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { normalizeWorkspaceDir } from './workspace-path.ts';

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 8 << 20;

export interface MergeToBaseInput {
  root: string;
  sourceBranch?: string;
  baseBranch: string;
  /** Pushes `baseBranch` to origin only when explicitly `true`. */
  push?: boolean;
  expectedBaseWorktreePath?: string | null;
  expectedSourceSha?: string;
}

export interface InspectMergeTargetsInput {
  root: string;
  sourceBranch?: string;
  baseBranch: string;
}

export interface InspectMergeTargetsResult {
  ok: boolean;
  rootTop: string | null;
  baseWorktreePath: string | null;
  sourceSha?: string | null;
  error: string | null;
}

export interface MergeToBaseResult {
  ok: boolean;
  merged: boolean;
  pushed: boolean;
  alreadyUpToDate?: boolean;
  checkedOutBaseBranch?: boolean;
  sourceBranch: string;
  baseBranch: string;
  mergeCommitSha: string | null;
  pushError?: string | null;
  error?: string | null;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const message = (stderr || stdout || error.message).trim().slice(0, 1500);
          reject(Object.assign(new Error(message), { code: error.code }));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await runGit(cwd, args)).trim();
  } catch {
    return null;
  }
}

function parseStrictNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseTrackedDirtyPaths(porcelainZ: string): string[] {
  if (!porcelainZ) return [];
  const dirty: string[] = [];
  const records = porcelainZ.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const filePath = rec.slice(3);
    if (!filePath) continue;
    if ((x === '?' && y === '?') || (x === '!' && y === '!')) continue;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    dirty.push(filePath);
  }
  return dirty;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
}

function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null };
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function detectInProgressGitOperation(cwd: string): Promise<string | null> {
  const markers: Array<{ ref: string; label: string }> = [
    { ref: 'MERGE_HEAD', label: 'слияние (MERGE_HEAD)' },
    { ref: 'CHERRY_PICK_HEAD', label: 'cherry-pick (CHERRY_PICK_HEAD)' },
    { ref: 'REVERT_HEAD', label: 'revert (REVERT_HEAD)' },
    { ref: 'REBASE_HEAD', label: 'rebase (REBASE_HEAD)' },
    { ref: 'rebase-merge', label: 'rebase (rebase-merge)' },
    { ref: 'rebase-apply', label: 'rebase/am (rebase-apply)' },
    { ref: 'BISECT_LOG', label: 'bisect (BISECT_LOG)' },
  ];
  for (const m of markers) {
    const rawPath = await tryGit(cwd, ['rev-parse', '--git-path', m.ref]);
    if (!rawPath) {
      return `не удалось проверить состояние git (${m.ref})`;
    }
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    const check = await stat(resolved).then(
      () => ({ state: 'exists' as const }),
      (err: NodeJS.ErrnoException) =>
        err?.code === 'ENOENT'
          ? { state: 'missing' as const }
          : { state: 'error' as const, code: err?.code || err?.message || 'stat_error' },
    );
    if (check.state === 'exists') return m.label;
    if (check.state === 'error') {
      return `не удалось проверить маркер git ${m.ref} (${check.code})`;
    }
  }
  return null;
}

async function isOwnInProgressMerge(
  cwd: string,
  sourceSha: string,
  mergeMessage: string,
  mergeErrorMsg: string,
): Promise<boolean> {
  if (/(?:MERGE_HEAD exists|not concluded your merge|unmerged files|You have not concluded)/i.test(mergeErrorMsg)) {
    return false;
  }
  const mergeHeadRawPath = await tryGit(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD']);
  const mergeMsgRawPath = await tryGit(cwd, ['rev-parse', '--git-path', 'MERGE_MSG']);
  if (!mergeHeadRawPath || !mergeMsgRawPath) return false;
  const mergeHeadPath = path.isAbsolute(mergeHeadRawPath) ? mergeHeadRawPath : path.resolve(cwd, mergeHeadRawPath);
  const mergeMsgPath = path.isAbsolute(mergeMsgRawPath) ? mergeMsgRawPath : path.resolve(cwd, mergeMsgRawPath);
  try {
    const [headContent, msgContent] = await Promise.all([
      readFile(mergeHeadPath, 'utf8'),
      readFile(mergeMsgPath, 'utf8'),
    ]);
    const mergeHeads = headContent
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    if (mergeHeads.length !== 1 || mergeHeads[0]!.toLowerCase() !== sourceSha.toLowerCase()) {
      return false;
    }
    const firstMsgLine = (msgContent.split(/\r?\n/)[0] ?? '').trim();
    return firstMsgLine === mergeMessage.trim();
  } catch {
    return false;
  }
}

async function verifyActiveBaseBranch(
  cwd: string,
  baseBranch: string,
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const activeBranch = (await tryGit(cwd, ['branch', '--show-current'])) ?? '';
  if (activeBranch !== baseBranch) {
    return {
      ok: false,
      error: `Рабочая копия (${cwd}) переключена с ${baseBranch} на «${activeBranch || 'detached HEAD'}». Слияние отменено.`,
    };
  }
  const headSha = await tryGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const baseRefSha = await tryGit(cwd, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`]);
  if (!headSha || !baseRefSha || headSha !== baseRefSha) {
    return {
      ok: false,
      error: `HEAD рабочей копии (${cwd}) не совпадает с refs/heads/${baseBranch} перед слиянием.`,
    };
  }
  return { ok: true, sha: headSha };
}

async function verifyMergedIntoBase(
  cwd: string,
  baseBranch: string,
  sourceSha: string,
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const currentAfter = (await tryGit(cwd, ['branch', '--show-current'])) ?? '';
  if (currentAfter !== baseBranch) {
    return {
      ok: false,
      error: `После слияния текущая ветка рабочей копии (${currentAfter || 'detached HEAD'}) не совпадает с целевой веткой ${baseBranch}.`,
    };
  }
  const headSha = await tryGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const baseRefSha = await tryGit(cwd, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`]);
  if (!headSha || !baseRefSha || headSha !== baseRefSha) {
    return {
      ok: false,
      error: `HEAD рабочей копии не совпадает с refs/heads/${baseBranch} после слияния.`,
    };
  }
  try {
    // Verify sourceSha is an ancestor of the EXACT headSha that will be returned and pushed (not a mutable branch ref).
    await runGit(cwd, ['merge-base', '--is-ancestor', sourceSha, headSha]);
  } catch {
    return {
      ok: false,
      error: `Коммит ${sourceSha.slice(0, 7)} не вошёл в проверенный коммит ${headSha.slice(0, 7)} ветки ${baseBranch} после слияния.`,
    };
  }
  return { ok: true, sha: headSha };
}

async function trackedDirtyFiles(cwd: string): Promise<string[]> {
  const out = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all']);
  return parseTrackedDirtyPaths(out);
}

// A directory rename on the base can move incoming files to paths absent
// from the source diff. Even aborting an ort conflict can delete ignored data.
async function checkLocalMergeCollisions(
  targetCwd: string,
  sourceSha: string,
  baseBranch: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const base = await verifyActiveBaseBranch(targetCwd, baseBranch);
  if (!base.ok) return base;
  try {
    const worktreeTop = (await runGit(targetCwd, ['rev-parse', '--show-toplevel'])).trim() || targetCwd;
    // Fast-forwards already have a known result, including on older Git versions.
    let resultTree = sourceSha;
    if (await tryGit(worktreeTop, ['merge-base', '--is-ancestor', base.sha, sourceSha]) === null) {
      try {
        resultTree = (await runGit(worktreeTop, ['merge-tree', '--write-tree', base.sha, sourceSha])).trim();
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 1) {
          return { ok: false, error: `Конфликт слияния в ${baseBranch}. Решите конфликт вручную. Слияние не начато.` };
        }
        throw err;
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(resultTree)) {
        throw new Error('Git не вернул дерево результата слияния.');
      }
    }

    const diffRaw = await runGit(worktreeTop, [
      'diff', '--name-only', '--no-relative', '-z', '--no-renames', base.sha, resultTree, '--',
    ]);
    const ignoreCaseCfg = (await tryGit(worktreeTop, ['config', '--bool', 'core.ignorecase']))?.toLowerCase();
    const ignoreCase =
      ignoreCaseCfg === 'true' ||
      (ignoreCaseCfg !== 'false' && (process.platform === 'darwin' || process.platform === 'win32'));
    const norm = (p: string): string => {
      const posix = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      return ignoreCase ? posix.toLowerCase() : posix;
    };

    const incomingByKey = new Map<string, string>();
    for (const entry of diffRaw.split('\0')) {
      if (!entry) continue;
      const key = norm(entry);
      if (key && !incomingByKey.has(key)) incomingByKey.set(key, entry);
    }

    const trackedRaw = await runGit(worktreeTop, ['ls-files', '--full-name', '-z']);
    const trackedKeys = new Set<string>();
    const trackedDirs = new Set<string>();
    for (const entry of trackedRaw.split('\0')) {
      if (!entry) continue;
      const key = norm(entry);
      if (!key) continue;
      trackedKeys.add(key);
      const parts = entry.replace(/\\/g, '/').split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = norm(parts.slice(0, i).join('/'));
        if (prefix) trackedDirs.add(prefix);
      }
    }

    // Without `--exclude-standard`, `git ls-files --others` returns BOTH untracked AND gitignored files.
    const othersRaw = await runGit(worktreeTop, ['ls-files', '--others', '--full-name', '-z']);
    const otherExact = new Map<string, string>();
    const otherUnderDir = new Map<string, string>();
    for (const entry of othersRaw.split('\0')) {
      if (!entry) continue;
      const key = norm(entry);
      if (!key || trackedKeys.has(key)) continue;
      if (!otherExact.has(key)) otherExact.set(key, entry);
      const parts = entry.replace(/\\/g, '/').split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = norm(parts.slice(0, i).join('/'));
        if (prefix && !otherUnderDir.has(prefix)) otherUnderDir.set(prefix, entry);
      }
    }

    const collisions: string[] = [];
    const seenCollisions = new Set<string>();
    const recordCollision = (displayPath: string) => {
      const key = norm(displayPath);
      if (key && !seenCollisions.has(key)) {
        seenCollisions.add(key);
        collisions.push(displayPath);
      }
    };

    for (const [incKey, incPath] of incomingByKey.entries()) {
      if (!trackedKeys.has(incKey)) {
        const exactHit = otherExact.get(incKey);
        if (exactHit) {
          recordCollision(exactHit);
          continue;
        }
        const nestedHit = otherUnderDir.get(incKey);
        if (nestedHit) {
          recordCollision(nestedHit);
          continue;
        }
      }

      const parts = incPath.replace(/\\/g, '/').split('/');
      let ancestorHit = false;
      for (let i = 1; i < parts.length; i += 1) {
        const anc = parts.slice(0, i).join('/');
        const ancKey = norm(anc);
        if (!ancKey) continue;
        const ancOther = otherExact.get(ancKey);
        if (ancOther) {
          recordCollision(ancOther);
          ancestorHit = true;
          break;
        }
        if (!trackedKeys.has(ancKey) && !trackedDirs.has(ancKey)) {
          const ancStat = await lstat(path.join(worktreeTop, anc)).catch(() => null);
          if (ancStat && !ancStat.isDirectory()) {
            recordCollision(anc);
            ancestorHit = true;
            break;
          }
        }
      }
      if (ancestorHit) continue;

      if (!trackedKeys.has(incKey) && !trackedDirs.has(incKey)) {
        const leafStat = await lstat(path.join(worktreeTop, incPath)).catch(() => null);
        if (leafStat) {
          recordCollision(incPath);
        }
      }
    }

    if (collisions.length > 0) {
      const sample = collisions.slice(0, 4).join(', ');
      const more = collisions.length > 4 ? ` и ещё ${collisions.length - 4}` : '';
      return {
        ok: false,
        error: `Слияние в ${baseBranch} перезаписало бы локальные неотслеживаемые или игнорируемые файлы (${sample}${more}). Переместите или удалите их вручную перед слиянием.`,
      };
    }

    // The preview is valid only for the exact base commit we inspected.
    const current = await verifyActiveBaseBranch(targetCwd, baseBranch);
    if (!current.ok) return current;
    if (current.sha !== base.sha) {
      return { ok: false, error: `Ветка ${baseBranch} изменилась во время проверки. Повторите слияние.` };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Не удалось проверить коллизии локальных файлов перед слиянием в ${baseBranch}: ${msg}`,
    };
  }
}

async function assertValidBranchRef(cwd: string, branch: string, label: string): Promise<void> {
  const ok = await tryGit(cwd, ['check-ref-format', '--branch', branch]);
  if (!ok) {
    throw new Error(`Недопустимое имя ${label}: «${branch}».`);
  }
}

async function findRemoteOrigin(cwd: string): Promise<boolean> {
  const url = await tryGit(cwd, ['remote', 'get-url', 'origin']);
  return Boolean(url);
}

async function pushBaseBranch(
  cwd: string,
  baseBranch: string,
  verifiedCommitSha: string,
): Promise<{ pushed: boolean; pushError: string | null }> {
  const hasOrigin = await findRemoteOrigin(cwd);
  if (!hasOrigin) {
    return { pushed: false, pushError: 'Удалённый репозиторий origin не настроен — слияние выполнено только локально.' };
  }
  try {
    // Push the exact verified commit SHA (non-force) so a concurrent move of refs/heads/<baseBranch> cannot be pushed.
    await runGit(cwd, ['push', 'origin', `${verifiedCommitSha}:refs/heads/${baseBranch}`]);
    return { pushed: true, pushError: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { pushed: false, pushError: msg || 'Не удалось выполнить git push.' };
  }
}

/**
 * Safely merges `sourceBranch` (default: current branch of `root`) into `baseBranch`
 * without `--force`, handling both regular checkouts and linked worktrees where `baseBranch`
 * is checked out in another worktree. Pushes `baseBranch` to `origin` only on explicit `push: true`.
 */
export async function inspectMergeTargets(
  input: InspectMergeTargetsInput,
): Promise<InspectMergeTargetsResult> {
  const baseBranch = input.baseBranch.trim();
  if (!baseBranch) {
    return {
      ok: false,
      rootTop: null,
      baseWorktreePath: null,
      error: 'Не указана целевая ветка для слияния.',
    };
  }
  const info = await stat(input.root).catch(() => null);
  if (!info?.isDirectory()) {
    return {
      ok: false,
      rootTop: null,
      baseWorktreePath: null,
      error: `Рабочая папка недоступна: ${input.root}`,
    };
  }
  try {
    await assertValidBranchRef(input.root, baseBranch, 'целевой ветки');
    const rootTop = (await runGit(input.root, ['rev-parse', '--show-toplevel'])).trim();
    if (!rootTop) {
      return {
        ok: false,
        rootTop: null,
        baseWorktreePath: null,
        error: 'Не удалось определить корень git-репозитория.',
      };
    }
    const normalizedRootTop = path.resolve(rootTop);
    const worktreesRaw = await runGit(input.root, ['worktree', 'list', '--porcelain']);
    const worktrees = parseWorktreeList(worktreesRaw);
    const baseWorktree = worktrees.find(
      wt => wt.branch === baseBranch && normalizeWorkspaceDir(path.resolve(wt.path)) !== normalizeWorkspaceDir(normalizedRootTop),
    );
    let sourceSha: string | null = null;
    const trimmedSource = input.sourceBranch?.trim();
    if (trimmedSource) {
      await assertValidBranchRef(input.root, trimmedSource, 'исходной ветки');
      sourceSha = await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${trimmedSource}^{commit}`]);
      if (!sourceSha) {
        return {
          ok: false,
          rootTop: null,
          baseWorktreePath: null,
          sourceSha: null,
          error: `Локальная ветка «${trimmedSource}» не найдена.`,
        };
      }
    }
    return {
      ok: true,
      rootTop: normalizedRootTop,
      baseWorktreePath: baseWorktree ? path.resolve(baseWorktree.path) : null,
      sourceSha,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      rootTop: null,
      baseWorktreePath: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function mergeBranchToBase(input: MergeToBaseInput): Promise<MergeToBaseResult> {
  const baseBranch = input.baseBranch.trim();
  const shouldPush = input.push === true;

  const info = await stat(input.root).catch(() => null);
  if (!info?.isDirectory()) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: input.sourceBranch?.trim() ?? '',
      baseBranch,
      mergeCommitSha: null,
      error: `Рабочая папка недоступна: ${input.root}`,
    };
  }

  const inside = await tryGit(input.root, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: input.sourceBranch?.trim() ?? '',
      baseBranch,
      mergeCommitSha: null,
      error: 'Текущая папка не является git-репозиторием.',
    };
  }

  const currentBranch = await tryGit(input.root, ['branch', '--show-current']);
  const sourceBranch = (input.sourceBranch?.trim() || currentBranch || '').trim();
  if (!sourceBranch) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: '',
      baseBranch,
      mergeCommitSha: null,
      error: 'Не удалось определить текущую ветку (detached HEAD).',
    };
  }

  try {
    await assertValidBranchRef(input.root, sourceBranch, 'исходной ветки');
    await assertValidBranchRef(input.root, baseBranch, 'целевой ветки');
  } catch (err) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (sourceBranch === baseBranch) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Ветка уже находится на ${baseBranch}.`,
    };
  }

  const sourceSha = await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${sourceBranch}^{commit}`]);
  if (!sourceSha) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Локальная ветка «${sourceBranch}» не найдена.`,
    };
  }
  if (
    input.expectedSourceSha &&
    sourceSha.toLowerCase() !== input.expectedSourceSha.trim().toLowerCase()
  ) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Исходная ветка «${sourceBranch}» изменилась перед слиянием (${input.expectedSourceSha.slice(0, 7)} → ${sourceSha.slice(0, 7)}). Обновите состояние и повторите.`,
    };
  }

  // Strictly verify worktree topology and expectedBaseWorktreePath BEFORE any mutating git command
  // (including creating a local tracking base branch or re-pushing when aheadCount === 0).
  let worktrees: WorktreeEntry[];
  let normalizedRootTop: string;
  try {
    const rootTop = (await runGit(input.root, ['rev-parse', '--show-toplevel'])).trim();
    if (!rootTop) throw new Error('Не удалось определить корень git-репозитория.');
    normalizedRootTop = path.resolve(rootTop);
    const worktreesRaw = await runGit(input.root, ['worktree', 'list', '--porcelain']);
    worktrees = parseWorktreeList(worktreesRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Не удалось проверить рабочие копии git перед слиянием: ${msg}`.trim(),
    };
  }

  const baseWorktree = worktrees.find(
    wt => wt.branch === baseBranch && normalizeWorkspaceDir(path.resolve(wt.path)) !== normalizeWorkspaceDir(normalizedRootTop),
  );
  if (input.expectedBaseWorktreePath !== undefined) {
    const actualKey = baseWorktree ? normalizeWorkspaceDir(path.resolve(baseWorktree.path)) : null;
    const expectedKey = input.expectedBaseWorktreePath
      ? normalizeWorkspaceDir(path.resolve(input.expectedBaseWorktreePath))
      : null;
    if (actualKey !== expectedKey) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `Состав рабочих копий ветки ${baseBranch} изменился перед слиянием. Обновите состояние и повторите.`,
      };
    }
  }

  // Reject any pre-existing in-progress git operation in BOTH source and base worktrees BEFORE any mutation
  // (including creating a local tracking base branch or re-pushing when aheadCount === 0).
  const preflightSourceOp = await detectInProgressGitOperation(input.root);
  if (preflightSourceOp) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `В рабочей копии уже выполняется незавершённая операция git: ${preflightSourceOp}. Завершите или отмените её вручную.`,
    };
  }
  if (baseWorktree) {
    const preflightBaseOp = await detectInProgressGitOperation(baseWorktree.path);
    if (preflightBaseOp) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `В рабочей копии ветки ${baseBranch} (${baseWorktree.path}) уже выполняется незавершённая операция git: ${preflightBaseOp}. Завершите или отмените её вручную.`,
      };
    }
  }

  let baseExists = Boolean(await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]));
  if (!baseExists) {
    const remoteBase = await tryGit(input.root, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`]);
    if (remoteBase) {
      await runGit(input.root, ['branch', '--track', baseBranch, `refs/remotes/origin/${baseBranch}`]);
      baseExists = true;
    }
  }
  if (!baseExists) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Целевая ветка «${baseBranch}» не найдена ни локально, ни на origin.`,
    };
  }

  const sourceDirty = await trackedDirtyFiles(input.root);
  if (sourceDirty.length > 0) {
    const sample = sourceDirty.slice(0, 4).join(', ');
    const more = sourceDirty.length > 4 ? ` и ещё ${sourceDirty.length - 4}` : '';
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Есть незакоммиченные правки в отслеживаемых файлах (${sample}${more}). Сначала сделайте коммит.`,
    };
  }

  let aheadCount: number;
  try {
    const aheadRaw = await runGit(input.root, ['rev-list', '--count', `refs/heads/${baseBranch}..${sourceSha}`]);
    const parsedAhead = parseStrictNonNegativeInt(aheadRaw);
    if (parsedAhead === null) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `Некорректный ответ git rev-list при подсчёте коммитов (${aheadRaw.trim().slice(0, 80)}).`,
      };
    }
    aheadCount = parsedAhead;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Не удалось подсчитать коммиты для слияния (git rev-list): ${msg}`,
    };
  }

  if (aheadCount === 0) {
    const baseSha = await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`]);
    let pushed = false;
    let pushError: string | null = null;
    if (shouldPush && baseSha) {
      const remoteRefExists = Boolean(
        await tryGit(input.root, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`]),
      );
      if (remoteRefExists) {
        try {
          const remoteAheadRaw = await runGit(input.root, ['rev-list', '--count', `refs/remotes/origin/${baseBranch}..${baseSha}`]);
          const remoteAhead = parseStrictNonNegativeInt(remoteAheadRaw);
          if (remoteAhead === null) {
            return {
              ok: false,
              merged: false,
              pushed: false,
              sourceBranch,
              baseBranch,
              mergeCommitSha: baseSha,
              error: `Некорректный ответ git rev-list при проверке origin/${baseBranch}.`,
            };
          }
          if (remoteAhead > 0) {
            await runGit(input.root, ['merge-base', '--is-ancestor', sourceSha, baseSha]);
            const pushRes = await pushBaseBranch(input.root, baseBranch, baseSha);
            pushed = pushRes.pushed;
            pushError = pushRes.pushError;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            merged: false,
            pushed: false,
            sourceBranch,
            baseBranch,
            mergeCommitSha: baseSha,
            error: `Не удалось сравнить ${baseBranch} с origin/${baseBranch}: ${msg}`,
          };
        }
      }
    }
    return {
      ok: true,
      merged: false,
      pushed,
      alreadyUpToDate: true,
      sourceBranch,
      baseBranch,
      mergeCommitSha: baseSha,
      pushError,
      error: null,
    };
  }

  const mergeMessage = `Merge branch '${sourceBranch}' into ${baseBranch}`;

  if (baseWorktree) {
    const baseDirty = await trackedDirtyFiles(baseWorktree.path);
    if (baseDirty.length > 0) {
      const sample = baseDirty.slice(0, 4).join(', ');
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `В рабочей копии ветки ${baseBranch} (${baseWorktree.path}) есть незакоммиченные изменения: ${sample}.`,
      };
    }
    const existingOp = await detectInProgressGitOperation(baseWorktree.path);
    if (existingOp) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `В рабочей копии ветки ${baseBranch} (${baseWorktree.path}) уже выполняется незавершённая операция git: ${existingOp}. Завершите или отмените её вручную.`,
      };
    }
    const baseCollisions = await checkLocalMergeCollisions(baseWorktree.path, sourceSha, baseBranch);
    if (!baseCollisions.ok) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: baseCollisions.error,
      };
    }

    try {
      await runGit(baseWorktree.path, ['merge', '--no-overwrite-ignore', '--no-edit', '-m', mergeMessage, sourceSha]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const ownMergeActive = await isOwnInProgressMerge(baseWorktree.path, sourceSha, mergeMessage, msg);
      let abortNote = 'состояние не изменено (чужая операция не затрагивалась)';
      if (ownMergeActive) {
        try {
          await runGit(baseWorktree.path, ['merge', '--abort']);
          abortNote = 'состояние восстановлено';
        } catch (abortErr) {
          const abortMsg = abortErr instanceof Error ? abortErr.message : String(abortErr);
          abortNote = `не удалось выполнить merge --abort (${abortMsg})`;
        }
      } else if (!(await detectInProgressGitOperation(baseWorktree.path))) {
        abortNote = 'состояние не изменено';
      }
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `Конфликт слияния ${sourceBranch} → ${baseBranch}; ${abortNote}. ${msg}`.trim(),
      };
    }

    const verified = await verifyMergedIntoBase(baseWorktree.path, baseBranch, sourceSha);
    if (!verified.ok) {
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: verified.error,
      };
    }
    const pushRes = shouldPush ? await pushBaseBranch(baseWorktree.path, baseBranch, verified.sha) : { pushed: false, pushError: null };
    return {
      ok: true,
      merged: true,
      pushed: pushRes.pushed,
      checkedOutBaseBranch: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: verified.sha,
      pushError: pushRes.pushError,
      error: null,
    };
  }

  // Merge in current checkout: switch to baseBranch -> verify clean + no in-progress op + active branch -> merge -> verify -> push
  try {
    await runGit(input.root, ['switch', '--no-overwrite-ignore', baseBranch]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Не удалось переключиться на ветку ${baseBranch}: ${msg}`,
    };
  }

  const postSwitchDirty = await trackedDirtyFiles(input.root);
  if (postSwitchDirty.length > 0) {
    const sample = postSwitchDirty.slice(0, 4).join(', ');
    if (currentBranch && currentBranch !== baseBranch) {
      await tryGit(input.root, ['switch', '--no-overwrite-ignore', currentBranch]);
    }
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `После переключения на ${baseBranch} обнаружены незакоммиченные правки: ${sample}.`,
    };
  }
  const postSwitchOp = await detectInProgressGitOperation(input.root);
  if (postSwitchOp) {
    if (currentBranch && currentBranch !== baseBranch) {
      await tryGit(input.root, ['switch', '--no-overwrite-ignore', currentBranch]);
    }
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `В рабочей копии выполняется незавершённая операция git: ${postSwitchOp}. Завершите или отмените её вручную.`,
    };
  }
  const singleCollisions = await checkLocalMergeCollisions(normalizedRootTop, sourceSha, baseBranch);
  if (!singleCollisions.ok) {
    if (currentBranch && currentBranch !== baseBranch) {
      await tryGit(input.root, ['switch', '--no-overwrite-ignore', currentBranch]);
    }
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: singleCollisions.error,
    };
  }

  try {
    await runGit(input.root, ['merge', '--no-overwrite-ignore', '--no-edit', '-m', mergeMessage, sourceSha]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const ownMergeActive = await isOwnInProgressMerge(input.root, sourceSha, mergeMessage, msg);
    let abortNote = currentBranch && currentBranch !== baseBranch
      ? `возвращена ветка ${currentBranch}`
      : 'состояние восстановлено';
    if (ownMergeActive) {
      try {
        await runGit(input.root, ['merge', '--abort']);
      } catch (abortErr) {
        const abortMsg = abortErr instanceof Error ? abortErr.message : String(abortErr);
        abortNote = `не удалось выполнить merge --abort (${abortMsg})`;
      }
      if (currentBranch && currentBranch !== baseBranch) {
        await tryGit(input.root, ['switch', '--no-overwrite-ignore', currentBranch]);
      }
    } else if (!(await detectInProgressGitOperation(input.root))) {
      if (currentBranch && currentBranch !== baseBranch) {
        await tryGit(input.root, ['switch', '--no-overwrite-ignore', currentBranch]);
        abortNote = `состояние не изменено, возвращена ветка ${currentBranch}`;
      } else {
        abortNote = 'состояние не изменено';
      }
    } else {
      abortNote = 'обнаружена чужая операция — merge --abort не выполнялся';
    }
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Конфликт слияния ${sourceBranch} → ${baseBranch}; ${abortNote}. ${msg}`.trim(),
    };
  }

  const verified = await verifyMergedIntoBase(input.root, baseBranch, sourceSha);
  if (!verified.ok) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: verified.error,
    };
  }
  const pushRes = shouldPush ? await pushBaseBranch(input.root, baseBranch, verified.sha) : { pushed: false, pushError: null };
  return {
    ok: true,
    merged: true,
    pushed: pushRes.pushed,
    checkedOutBaseBranch: true,
    sourceBranch,
    baseBranch,
    mergeCommitSha: verified.sha,
    pushError: pushRes.pushError,
    error: null,
  };
}
