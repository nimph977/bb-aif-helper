import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import type { ExperimentalHostRpcContext, ExperimentalHostWatchEvent } from '@get-bb/plugin-sdk';
import { hostContract, hostSignals } from './contract.ts';
import { collectSnapshot, probeWorkspace, resolveSkillFile } from './project/reader.ts';
import { readDelegation, writeDelegation } from './handoff/delegation.ts';
import { readAifProjectConfigHost, writeAifProjectConfigHost } from './project/host-aif-config.ts';
import { savePlanDocument, markPlanVerified } from './plans/plan-document.ts';
import { WATCH_IGNORED, relevantChange } from './project/live-updates.ts';
import { createWorktree, removeWorktree } from './workspace/worktree.ts';
import { bringBack, headCommit, readBrief } from './workspace/parallel-git.ts';
import { inspectMergeTargets, mergeBranchToBase } from './workspace/git-merge.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { AIF_DIR, resolveTrustedAifDir, type TrustedAifDirs } from '../lib/handoff-core/seam/trusted-aif-dir.ts';

type Subscription = { dispose(): Promise<void> };
type HostContext = ExperimentalHostRpcContext<typeof hostSignals>;
type WatchEntry = { root: string; subs: Subscription[]; dirs: Set<string>; linked?: { target: string; sub: Promise<Subscription> } };
const watches = new Map<string, WatchEntry>();
const disposeAll = (subs: Subscription[] | undefined) => Promise.all((subs ?? []).map(sub => sub.dispose().catch(() => {})));
const disposeEntry = async (entry: WatchEntry | undefined) => {
  const linked = await entry?.linked?.sub.catch(() => undefined);
  await disposeAll([...(entry?.subs ?? []), ...(linked ? [linked] : [])]);
};
const canonicalWatchKey = async (root: string) => {
  const resolved = await realpath(root).catch(() => path.resolve(root));
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
};
const WATCH_OPTIONS = { debounceMs: 300, maxWaitMs: 1000 };
// BB shares one native watcher per directory: when BB's own workspace watcher on the same root
// skips a git-ignored directory (.ai-factory/, .bb/), a root subscription never sees changes
// there. A second subscription rooted at the directory itself does.
const SEPARATE_DIRS = ['.ai-factory', '.bb/aif-helper'];

const watchListener = (key: string, root: string, context: HostContext) =>
  async (event: ExperimentalHostWatchEvent, base: string, logical = path.relative(root, base)) => {
    try {
        if (event.kind === 'changed') {
          const relevant = event.changes.some(change => {
            const absolute = path.isAbsolute(change.path);
            const inside = absolute ? path.relative(base, change.path) : change.path;
            const rel = absolute && !logical ? inside : path.join(logical, inside);
            return relevantChange(rel);
          });
          if (relevant) await context.experimental_emitSignal('filesChanged', { root });
        } else if (event.kind === 'rescan-required') {
          await context.experimental_emitSignal('filesChanged', { root });
        } else {
          const current = watches.get(key);
          watches.delete(key);
          await disposeEntry(current);
          await context.experimental_emitSignal('watchLost', { root, reason: event.message.slice(0, 500) });
        }
      } catch { /* signal delivery must not escape the watcher listener */ }
  };

const trustedDir = (root: string, trusted: TrustedAifDirs) => realpath(root).then(real => resolveTrustedAifDir(real, trusted), () => null);
const isDirectory = (target: string) => stat(target).then(st => st.isDirectory(), () => false);

// A separate dir can appear after watch (savePlan creates .bb/aif-helper/): subscribe it then.
// Best-effort — the plan is already saved, so a watch failure must not fail the RPC.
const addSeparateWatches = async (root: string, context: HostContext) => {
  const key = await canonicalWatchKey(root);
  const entry = watches.get(key);
  if (!entry) return;
  const listener = watchListener(key, entry.root, context);
  for (const dir of SEPARATE_DIRS) {
    const full = path.join(entry.root, dir);
    if (entry.dirs.has(dir) || !await isDirectory(full)) continue;
    try {
      const sub = await context.experimental_watch({ rootPath: full, ...WATCH_OPTIONS }, event => listener(event, full));
      if (watches.get(key) !== entry) { await sub.dispose().catch(() => {}); break; }
      entry.subs.push(sub);
      entry.dirs.add(dir);
    } catch { /* retried on the next savePlan */ }
  }
};

// A native watcher rooted at a link may see nothing, so a trusted link is watched at its own folder. The link can
// appear, be allowed or move to another project's folder while the card is open: every status read follows it.
const followTrustedLink = async (root: string, trusted: TrustedAifDirs, context: HostContext) => {
  const key = await canonicalWatchKey(root);
  const target = await trustedDir(root, trusted);
  const entry = watches.get(key);
  if (!entry || (entry.linked?.target ?? null) === target) return;
  const previous = entry.linked;
  const listener = watchListener(key, entry.root, context);
  const linked = target === null ? undefined
    : { target, sub: context.experimental_watch({ rootPath: target, ...WATCH_OPTIONS }, event => listener(event, target, AIF_DIR)) };
  entry.linked = linked;
  await previous?.sub.then(sub => sub.dispose()).catch(() => {});
  try {
    const sub = await linked?.sub;
    if (watches.get(key) !== entry) await sub?.dispose();
  } catch { if (entry.linked === linked) entry.linked = undefined; /* retried on the next status read */ }
};

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    collect: async (input, context) => {
      // Keep status collection strictly read-only so it never mutates SKILL.md during active Handoff runs.
      await readDelegation(input.root, { readOnly: true, trustedAifDirs: input.trustedAifDirs }).catch(() => undefined);
      await followTrustedLink(input.root, input.trustedAifDirs, context).catch(() => undefined);
      return collectSnapshot(input, context.signal);
    },
    probeWorkspace: (input, context) => probeWorkspace(input.root, context.signal),
    delegation: input => readDelegation(input.root, { readOnly: input.readOnly, trustedAifDirs: input.trustedAifDirs }),
    setDelegation: input => writeDelegation(input.root, input.choice, input.role, input.trustedAifDirs),
    readAifConfig: input => readAifProjectConfigHost(input.root, input.trustedAifDirs),
    writeAifConfig: input =>
      writeAifProjectConfigHost(input.root, input.patch, {
        onlyIfUntouchedDefault: input.onlyIfUntouchedDefault,
        expectedRawSha256: input.expectedRawSha256,
        trustedAifDirs: input.trustedAifDirs,
      }),
    savePlan: async (input, context) => {
      const result = await savePlanDocument(input);
      await addSeparateWatches(input.root, context);
      return result;
    },
    markPlanVerified: input => markPlanVerified(input),
    createWorktree: input => createWorktree(input),
    resolveSkillFile,
    removeWorktree: input => removeWorktree(input),
    headCommit: input => headCommit(input),
    bringBack: input => bringBack(input),
    inspectMergeTargets: input => inspectMergeTargets(input),
    mergeToBase: input => mergeBranchToBase(input),
    readBrief: input => readBrief(input),
    watch: async (input, context) => {
      const root = input.root;
      const key = await canonicalWatchKey(root);
      if (watches.has(key)) return { ok: true as const };
      const listener = watchListener(key, root, context);
      const subs: Subscription[] = [await context.experimental_watch({ rootPath: root, ignoredPaths: WATCH_IGNORED, ...WATCH_OPTIONS }, event => listener(event, root))];
      const dirs = new Set<string>();
      try {
        for (const dir of SEPARATE_DIRS) {
          if (dir === AIF_DIR && await trustedDir(root, input.trustedAifDirs)) { dirs.add(dir); continue; }
          const full = path.join(root, dir);
          if (await isDirectory(full)) {
            subs.push(await context.experimental_watch({ rootPath: full, ...WATCH_OPTIONS }, event => listener(event, full)));
            dirs.add(dir);
          }
        }
      } catch (error) { await disposeAll(subs); throw error; }
      watches.set(key, { root, subs, dirs });
      await followTrustedLink(root, input.trustedAifDirs, context);
      return { ok: true as const };
    },
    unwatch: async input => {
      const key = await canonicalWatchKey(input.root);
      const current = watches.get(key);
      if (current) {
        watches.delete(key);
        await disposeEntry(current);
      }
      return { ok: true as const };
    },
    ...hwaHandlers,
  },
  dispose: async () => {
    const pending = [...watches.values()];
    watches.clear();
    await Promise.all(pending.map(disposeEntry));
  },
});
