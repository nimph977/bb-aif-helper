import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectMergeTargets, mergeBranchToBase } from '../src/workspace/git-merge.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function makeRepoWithOrigin(t: test.TestContext): { repoDir: string; originDir: string; baseTmp: string } {
  const baseTmp = mkdtempSync(path.join(tmpdir(), 'aif-git-merge-'));
  t.after(() => rmSync(baseTmp, { recursive: true, force: true }));
  const originDir = path.join(baseTmp, 'origin.git');
  const repoDir = path.join(baseTmp, 'repo');

  // A plain clone must check out main regardless of the machine's default branch.
  execFileSync('git', ['init', '--bare', '-b', 'main', originDir], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  // The conflict test checks the restored file's exact LF bytes.
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'commit.gpgsign', 'false']);
  git(repoDir, ['remote', 'add', 'origin', originDir]);

  writeFileSync(path.join(repoDir, 'README.md'), 'initial\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'init']);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  return { repoDir, originDir, baseTmp };
}

test('mergeBranchToBase merges feature branch into main and pushes to origin, tolerating untracked files', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/demo']);
  writeFileSync(path.join(repoDir, 'feature.txt'), 'hello\n', 'utf8');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: demo']);
  // Stray untracked file should not block merging committed work
  writeFileSync(path.join(repoDir, 'AGENTS.md.ssd-2026-11-24'), 'untracked note\n', 'utf8');

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.equal(res.sourceBranch, 'feature/demo');
  assert.equal(res.baseBranch, 'main');
  assert.ok(res.mergeCommitSha);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), res.mergeCommitSha);
  assert.equal(existsSync(path.join(repoDir, 'AGENTS.md.ssd-2026-11-24')), true);
});

test('mergeBranchToBase completes locally and never pushes without explicit push: true', async t => {
  for (const linked of [false, true]) {
    const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
    const originBefore = git(originDir, ['rev-parse', 'refs/heads/main']);
    const root = linked ? path.join(baseTmp, 'wt-feature') : repoDir;
    git(repoDir, linked ? ['worktree', 'add', '-b', 'feature', root] : ['switch', '-c', 'feature']);
    writeFileSync(path.join(root, 'feature.ts'), 'export const x = 1;\n', 'utf8');
    git(root, ['add', 'feature.ts']);
    git(root, ['commit', '--no-verify', '-m', 'feat']);

    const input = { root, sourceBranch: 'feature', baseBranch: 'main' };
    const res = await mergeBranchToBase(input);
    assert.equal(res.ok, true, res.error ?? undefined);
    assert.equal(res.merged, true);
    assert.equal(res.pushed, false);
    assert.equal(res.pushError, null);
    const mainSha = git(repoDir, ['rev-parse', 'refs/heads/main']);
    assert.equal(mainSha, git(repoDir, ['rev-parse', 'refs/heads/feature']));
    assert.equal(res.mergeCommitSha, mainSha);

    // A repeat click sees main ahead of origin/main but still must not push it.
    const again = await mergeBranchToBase(input);
    assert.equal(again.ok, true, again.error ?? undefined);
    assert.equal(again.alreadyUpToDate, true);
    assert.equal(again.pushed, false);
    assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainSha);
    assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originBefore);

    // The explicit push path still delivers the locally merged base branch.
    const pushed = await mergeBranchToBase({ ...input, push: true });
    assert.equal(pushed.pushed, true, pushed.pushError ?? undefined);
    assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), mainSha);
  }
});

test('mergeBranchToBase refuses when tracked files have uncommitted changes', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/dirty']);
  writeFileSync(path.join(repoDir, 'feature.txt'), 'committed\n', 'utf8');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: committed']);
  writeFileSync(path.join(repoDir, 'README.md'), 'modified tracked file\n', 'utf8');

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.match(res.error ?? '', /README\.md/);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'feature/dirty');
});

test('mergeBranchToBase aborts cleanly and restores source branch on merge conflict', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/conflict']);
  writeFileSync(path.join(repoDir, 'README.md'), 'from feature\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: edit readme']);

  git(repoDir, ['checkout', 'main']);
  writeFileSync(path.join(repoDir, 'README.md'), 'from main\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: edit readme']);

  git(repoDir, ['checkout', 'feature/conflict']);
  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.match(res.error ?? '', /Конфликт слияния/);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'feature/conflict');
  assert.equal(readFileSync(path.join(repoDir, 'README.md'), 'utf8'), 'from feature\n');
});

test('mergeBranchToBase merges from linked worktree when baseBranch is checked out in main checkout', async t => {
  const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
  const wtDir = path.join(baseTmp, 'wt-task');
  git(repoDir, ['worktree', 'add', '-b', 'feature/wt-task', wtDir, 'main']);
  writeFileSync(path.join(wtDir, 'wt.txt'), 'worktree change\n', 'utf8');
  git(wtDir, ['add', 'wt.txt']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: worktree change']);

  const res = await mergeBranchToBase({ root: wtDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true);
  assert.equal(res.checkedOutBaseBranch, false);
  assert.equal(existsSync(path.join(repoDir, 'wt.txt')), true);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), res.mergeCommitSha);
});

test('mergeBranchToBase preserves local merge and reports pushError when origin is missing', async t => {
  const baseTmp = mkdtempSync(path.join(tmpdir(), 'aif-git-no-origin-'));
  t.after(() => rmSync(baseTmp, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main', baseTmp], { stdio: 'ignore' });
  git(baseTmp, ['config', 'user.name', 'Test User']);
  git(baseTmp, ['config', 'user.email', 'test@example.com']);
  git(baseTmp, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(baseTmp, 'a.txt'), '1\n', 'utf8');
  git(baseTmp, ['add', 'a.txt']);
  git(baseTmp, ['commit', '--no-verify', '-m', 'init']);
  git(baseTmp, ['checkout', '-b', 'feature/local']);
  writeFileSync(path.join(baseTmp, 'b.txt'), '2\n', 'utf8');
  git(baseTmp, ['add', 'b.txt']);
  git(baseTmp, ['commit', '--no-verify', '-m', 'local work']);

  const res = await mergeBranchToBase({ root: baseTmp, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, false);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.match(res.pushError ?? '', /origin/i);
  assert.equal(git(baseTmp, ['branch', '--show-current']), 'main');
});

test('mergeBranchToBase preserves local merge and reports pushError when non-force push to origin is rejected', async t => {
  const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/diverged']);
  writeFileSync(path.join(repoDir, 'diverged.txt'), 'feature commit\n', 'utf8');
  git(repoDir, ['add', 'diverged.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: diverged']);

  // Advance origin/main from a separate clone so non-force push from repoDir is rejected
  const otherClone = path.join(baseTmp, 'other-clone');
  execFileSync('git', ['clone', originDir, otherClone], { stdio: 'ignore' });
  git(otherClone, ['config', 'user.name', 'Other User']);
  git(otherClone, ['config', 'user.email', 'other@example.com']);
  git(otherClone, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(otherClone, 'upstream.txt'), 'upstream advance\n', 'utf8');
  git(otherClone, ['add', 'upstream.txt']);
  git(otherClone, ['commit', '--no-verify', '-m', 'chore: upstream advance']);
  git(otherClone, ['push', 'origin', 'main']);

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, false);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.ok(res.mergeCommitSha);
  assert.ok(res.pushError && res.pushError.length > 0, 'expected non-empty pushError on rejected non-force push');
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(existsSync(path.join(repoDir, 'diverged.txt')), true);
});

test('mergeBranchToBase merges branch commit (not same-named tag) and pushes full refspec in regular checkout', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  // Create a decoy branch commit and tag it with the exact name of the feature branch AND base branch.
  git(repoDir, ['checkout', '-b', 'decoy']);
  writeFileSync(path.join(repoDir, 'decoy.txt'), 'wrong tag commit\n', 'utf8');
  git(repoDir, ['add', 'decoy.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: decoy commit']);
  const decoySha = git(repoDir, ['rev-parse', 'HEAD']);
  git(repoDir, ['tag', 'feature/tagged', decoySha]);
  git(repoDir, ['tag', 'main', decoySha]);

  // Now create the real feature branch off main with a different commit.
  git(repoDir, ['checkout', 'main']);
  git(repoDir, ['checkout', '-b', 'feature/tagged']);
  writeFileSync(path.join(repoDir, 'real-feature.txt'), 'real branch commit\n', 'utf8');
  git(repoDir, ['add', 'real-feature.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: real branch work']);
  const realBranchSha = git(repoDir, ['rev-parse', 'refs/heads/feature/tagged']);

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true, res.error ?? undefined);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true, res.pushError ?? undefined);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.equal(existsSync(path.join(repoDir, 'real-feature.txt')), true);
  assert.equal(existsSync(path.join(repoDir, 'decoy.txt')), false);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), realBranchSha);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), realBranchSha);
});

test('mergeBranchToBase merges branch commit (not same-named tag) and pushes full refspec from linked worktree', async t => {
  const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
  // Create a decoy commit and tag it with the exact worktree branch name AND base branch name.
  git(repoDir, ['checkout', '-b', 'decoy-wt']);
  writeFileSync(path.join(repoDir, 'decoy-wt.txt'), 'wrong tag commit\n', 'utf8');
  git(repoDir, ['add', 'decoy-wt.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: decoy wt']);
  const decoySha = git(repoDir, ['rev-parse', 'HEAD']);
  git(repoDir, ['tag', 'feature/wt-tagged', decoySha]);
  git(repoDir, ['tag', 'main', decoySha]);
  git(repoDir, ['checkout', 'main']);

  const wtDir = path.join(baseTmp, 'wt-tagged');
  git(repoDir, ['worktree', 'add', '-b', 'feature/wt-tagged', wtDir, 'refs/heads/main']);
  writeFileSync(path.join(wtDir, 'real-wt.txt'), 'real wt commit\n', 'utf8');
  git(wtDir, ['add', 'real-wt.txt']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: real wt work']);
  const realBranchSha = git(wtDir, ['rev-parse', 'refs/heads/feature/wt-tagged']);

  const res = await mergeBranchToBase({ root: wtDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true, res.error ?? undefined);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true, res.pushError ?? undefined);
  assert.equal(res.checkedOutBaseBranch, false);
  assert.equal(existsSync(path.join(repoDir, 'real-wt.txt')), true);
  assert.equal(existsSync(path.join(repoDir, 'decoy-wt.txt')), false);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), realBranchSha);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), realBranchSha);
});

test('mergeBranchToBase fails closed without pushing when git rev-list --count fails', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  // Advance local main by 1 unpushed commit so a mistaken alreadyUpToDate fallback would push main.
  writeFileSync(path.join(repoDir, 'unpushed-main.txt'), 'local main commit\n', 'utf8');
  git(repoDir, ['add', 'unpushed-main.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: unpushed local commit']);
  const originMainBefore = git(originDir, ['rev-parse', 'refs/heads/main']);

  git(repoDir, ['checkout', '-b', 'feature/corrupt-history']);
  writeFileSync(path.join(repoDir, 'c2.txt'), 'commit 2\n', 'utf8');
  git(repoDir, ['add', 'c2.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: commit 2']);
  const c2Sha = git(repoDir, ['rev-parse', 'HEAD']);

  writeFileSync(path.join(repoDir, 'c3.txt'), 'commit 3\n', 'utf8');
  git(repoDir, ['add', 'c3.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: commit 3']);

  // Remove the loose object for c2 so rev-parse on c3 still succeeds, while rev-list main..feature fails.
  const c2ObjectPath = path.join(repoDir, '.git', 'objects', c2Sha.slice(0, 2), c2Sha.slice(2));
  rmSync(c2ObjectPath, { force: true });

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.equal(res.pushed, false);
  assert.match(res.error ?? '', /rev-list/i);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originMainBefore);
});

test('inspectMergeTargets identifies separate base worktree and mergeBranchToBase rejects topology drift', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  const wtDir = path.join(path.dirname(repoDir), 'wt-target-check');
  git(repoDir, ['worktree', 'add', '-b', 'feature/wt-check', wtDir, 'main']);
  writeFileSync(path.join(wtDir, 'wt.txt'), 'change\n', 'utf8');
  git(wtDir, ['add', 'wt.txt']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: wt change']);

  const inspected = await inspectMergeTargets({ root: wtDir, baseBranch: 'main' });
  assert.equal(inspected.ok, true, inspected.error ?? undefined);
  assert.equal(inspected.rootTop, realpathSync(wtDir));
  assert.equal(inspected.baseWorktreePath, realpathSync(repoDir));

  // If expectedBaseWorktreePath disagrees with actual base worktree, mergeBranchToBase must fail closed.
  const mismatch = await mergeBranchToBase({
    root: wtDir,
    sourceBranch: 'feature/wt-check',
    baseBranch: 'main',
    push: false,
    expectedBaseWorktreePath: null,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.merged, false);
  assert.equal(mismatch.pushed, false);
  assert.match(mismatch.error ?? '', /изменился/i);
});

test('mergeBranchToBase checks worktree topology BEFORE re-pushing on aheadCount=0 and BEFORE creating a missing local base branch', async t => {
  // Case A: aheadCount === 0 (feature already merged into local main, local main ahead of origin/main by 1 commit)
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, 'unpushed.txt'), 'unpushed main\n', 'utf8');
  git(repoDir, ['add', 'unpushed.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: unpushed']);
  const originMainBefore = git(originDir, ['rev-parse', 'refs/heads/main']);
  git(repoDir, ['checkout', '-b', 'feature/already-merged']);

  const repushMismatch = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/already-merged',
    baseBranch: 'main',
    push: true,
    expectedBaseWorktreePath: '/non-matching/worktree',
  });
  assert.equal(repushMismatch.ok, false);
  assert.equal(repushMismatch.merged, false);
  assert.equal(repushMismatch.pushed, false);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originMainBefore);

  // Case B: local base branch does not exist yet (only origin/main exists); mismatch must abort BEFORE creating refs/heads/main
  git(repoDir, ['branch', '-D', 'main']);
  const createMismatch = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/already-merged',
    baseBranch: 'main',
    push: false,
    expectedBaseWorktreePath: '/non-matching/worktree',
  });
  assert.equal(createMismatch.ok, false);
  assert.equal(createMismatch.merged, false);
  assert.equal(createMismatch.pushed, false);
  assert.throws(() => git(repoDir, ['rev-parse', '--verify', 'refs/heads/main']), 'local main branch must not be created before topology check');
});

test('mergeBranchToBase refuses pre-existing in-progress git merge without calling merge --abort', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, 'conflict.txt'), 'base line\n', 'utf8');
  git(repoDir, ['add', 'conflict.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: base conflict file']);

  git(repoDir, ['checkout', '-b', 'feature/user-wip']);
  writeFileSync(path.join(repoDir, 'conflict.txt'), 'wip line\n', 'utf8');
  git(repoDir, ['add', 'conflict.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'wip: conflict line']);

  git(repoDir, ['checkout', '-b', 'feature/to-merge', 'main']);
  writeFileSync(path.join(repoDir, 'other.txt'), 'other change\n', 'utf8');
  git(repoDir, ['add', 'other.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: other change']);

  // Create a real MERGE_HEAD in main worktree (simulating user's own in-progress merge with clean tracked tree)
  git(repoDir, ['checkout', 'main']);
  const wipSha = git(repoDir, ['rev-parse', 'refs/heads/feature/user-wip']);
  const gitDir = git(repoDir, ['rev-parse', '--git-dir']);
  const mergeHeadPath = path.resolve(repoDir, gitDir, 'MERGE_HEAD');
  writeFileSync(mergeHeadPath, `${wipSha}\n`, 'utf8');

  const wtDir = path.join(path.dirname(repoDir), 'wt-preexisting-merge');
  git(repoDir, ['worktree', 'add', wtDir, 'feature/to-merge']);

  const res = await mergeBranchToBase({
    root: wtDir,
    sourceBranch: 'feature/to-merge',
    baseBranch: 'main',
    push: false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.equal(res.pushed, false);
  assert.match(res.error ?? '', /MERGE_HEAD/i);
  assert.equal(existsSync(mergeHeadPath), true, 'pre-existing user MERGE_HEAD must NOT be aborted');
});

test('round-8 regressions: preflight blocks MERGE_HEAD before branch creation and aheadCount=0 push, and expectedSourceSha rejects drift', async t => {
  // 1. Pre-existing MERGE_HEAD must block BEFORE re-pushing on aheadCount === 0
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, 'unpushed.txt'), 'unpushed main\n', 'utf8');
  git(repoDir, ['add', 'unpushed.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: unpushed']);
  const originBefore = git(originDir, ['rev-parse', 'refs/heads/main']);
  git(repoDir, ['checkout', '-b', 'feature/preflight-zero']);
  const headSha = git(repoDir, ['rev-parse', 'refs/heads/feature/preflight-zero']);
  const gitDir = git(repoDir, ['rev-parse', '--git-dir']);
  const mergeHeadPath = path.resolve(repoDir, gitDir, 'MERGE_HEAD');
  writeFileSync(mergeHeadPath, `${headSha}\n`, 'utf8');

  const zeroRes = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/preflight-zero',
    baseBranch: 'main',
    push: true,
  });
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.pushed, false);
  assert.match(zeroRes.error ?? '', /MERGE_HEAD/i);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originBefore, 'must NOT push origin/main while MERGE_HEAD exists');

  // 2. Pre-existing MERGE_HEAD must block BEFORE creating missing local base branch via branch --track
  git(repoDir, ['branch', '-D', 'main']);
  const trackRes = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/preflight-zero',
    baseBranch: 'main',
    push: false,
  });
  assert.equal(trackRes.ok, false);
  assert.match(trackRes.error ?? '', /MERGE_HEAD/i);
  assert.throws(() => git(repoDir, ['rev-parse', '--verify', 'refs/heads/main']), 'must NOT create local main while MERGE_HEAD exists');

  // 3. inspectMergeTargets reports exact sourceSha and mergeBranchToBase rejects mismatched expectedSourceSha
  rmSync(mergeHeadPath, { force: true });
  git(repoDir, ['branch', '--track', 'main', 'refs/remotes/origin/main']);
  const inspected = await inspectMergeTargets({
    root: repoDir,
    sourceBranch: 'feature/preflight-zero',
    baseBranch: 'main',
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.sourceSha, headSha);

  const wrongSha = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/preflight-zero',
    baseBranch: 'main',
    push: false,
    expectedSourceSha: '0'.repeat(40),
  });
  assert.equal(wrongSha.ok, false);
  assert.match(wrongSha.error ?? '', /изменилась/i);

  // 4. Round-9 Blocker 3: inspectMergeTargets fails closed when sourceBranch does not exist locally
  const missingSource = await inspectMergeTargets({
    root: repoDir,
    sourceBranch: 'feature/does-not-exist',
    baseBranch: 'main',
  });
  assert.equal(missingSource.ok, false);
  assert.equal(missingSource.sourceSha, null);
});

test('mergeBranchToBase refuses overwriting local gitignored file in separate base worktree while still allowing unrelated untracked files', async t => {
  const { repoDir, baseTmp } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\n', 'utf8');
  git(repoDir, ['add', '.gitignore']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: ignore settings.local']);
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);

  const wtDir = path.join(baseTmp, 'wt-force-ignored');
  git(repoDir, ['worktree', 'add', '-b', 'feature/force-ignored', wtDir, 'main']);
  writeFileSync(path.join(wtDir, 'settings.local'), 'tracked-from-feature\n', 'utf8');
  git(wtDir, ['add', '-f', 'settings.local']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: force-track settings.local']);

  // Base worktree has its own local gitignored settings.local + an unrelated untracked file
  const localIgnoredBytes = 'local-secret=keep-me\n';
  writeFileSync(path.join(repoDir, 'settings.local'), localIgnoredBytes, 'utf8');
  writeFileSync(path.join(repoDir, 'unrelated-untracked.txt'), 'safe untracked\n', 'utf8');

  const blocked = await mergeBranchToBase({
    root: wtDir,
    baseBranch: 'main',
    push: false,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.merged, false);
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localIgnoredBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);

  // Removing only the colliding gitignored file while keeping unrelated untracked file allows merge
  rmSync(path.join(repoDir, 'settings.local'));
  const allowed = await mergeBranchToBase({
    root: wtDir,
    baseBranch: 'main',
    push: false,
  });
  assert.equal(allowed.ok, true, allowed.error ?? undefined);
  assert.equal(allowed.merged, true);
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), 'tracked-from-feature\n');
  assert.equal(readFileSync(path.join(repoDir, 'unrelated-untracked.txt'), 'utf8'), 'safe untracked\n');
});

test('mergeBranchToBase refuses overwriting local gitignored file during git switch to baseBranch in single working copy', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\n', 'utf8');
  git(repoDir, ['add', '.gitignore']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: ignore settings.local']);

  // Create feature branch from common commit BEFORE main force-tracks settings.local
  git(repoDir, ['checkout', '-b', 'feature/local-ignored']);
  writeFileSync(path.join(repoDir, 'feature-work.txt'), 'work\n', 'utf8');
  git(repoDir, ['add', 'feature-work.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: add feature-work']);

  // Advance main with a force-tracked settings.local
  git(repoDir, ['checkout', 'main']);
  writeFileSync(path.join(repoDir, 'settings.local'), 'tracked-on-main\n', 'utf8');
  git(repoDir, ['add', '-f', 'settings.local']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: force-track settings.local']);
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);

  // Switch back to feature and create a local gitignored settings.local with precious local bytes
  git(repoDir, ['checkout', 'feature/local-ignored']);
  const localFeatureBytes = 'feature-local-secret=must-not-lose\n';
  writeFileSync(path.join(repoDir, 'settings.local'), localFeatureBytes, 'utf8');

  const res = await mergeBranchToBase({
    root: repoDir,
    baseBranch: 'main',
    push: false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'feature/local-ignored');
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localFeatureBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
});

test('mergeBranchToBase refuses overwriting local gitignored file on pre-merge collision in single working copy and restores active branch', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\n', 'utf8');
  git(repoDir, ['add', '.gitignore']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: ignore settings.local']);
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);

  // Feature branch force-tracks settings.local
  git(repoDir, ['checkout', '-b', 'feature/incoming-ignored']);
  writeFileSync(path.join(repoDir, 'settings.local'), 'tracked-from-feature\n', 'utf8');
  git(repoDir, ['add', '-f', 'settings.local']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: force-track settings.local']);

  // Helper branch does NOT track settings.local (same as main), and holds a local gitignored settings.local
  git(repoDir, ['checkout', '-b', 'helper/caller', 'main']);
  const localCallerBytes = 'caller-local-secret=preserve-me\n';
  writeFileSync(path.join(repoDir, 'settings.local'), localCallerBytes, 'utf8');

  const res = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/incoming-ignored',
    baseBranch: 'main',
    push: false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'helper/caller');
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localCallerBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
});

test('mergeBranchToBase refuses overwriting local gitignored file on diverged 3-way ort merge in separate base worktree while allowing unrelated ignored files', async t => {
  const { baseTmp, repoDir, originDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\nlocal-cache.ignored\n', 'utf8');
  git(repoDir, ['add', '.gitignore']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: ignore local files']);

  // Branch feature in a linked worktree and force-track settings.local
  const wtDir = path.join(baseTmp, 'wt-diverged-ignored');
  git(repoDir, ['worktree', 'add', '-b', 'feature/diverged-ignored', wtDir, 'main']);
  writeFileSync(path.join(wtDir, 'settings.local'), 'from-feature\n', 'utf8');
  git(wtDir, ['add', '-f', 'settings.local']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: track settings.local']);

  // Advance main independently so Git uses 3-way ort strategy (where --no-overwrite-ignore alone is bypassed by Git!)
  writeFileSync(path.join(repoDir, 'base.txt'), 'advance-main\n', 'utf8');
  git(repoDir, ['add', 'base.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: advance main']);
  git(repoDir, ['push', 'origin', 'main']);
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);
  const originMainBefore = git(originDir, ['rev-parse', 'refs/heads/main']);

  // Create colliding gitignored settings.local AND non-colliding gitignored + untracked files in base worktree
  const localOnlyBytes = 'local-only-diverged-worktree\n';
  writeFileSync(path.join(repoDir, 'settings.local'), localOnlyBytes, 'utf8');
  writeFileSync(path.join(repoDir, 'local-cache.ignored'), 'keep-ignored-cache\n', 'utf8');
  writeFileSync(path.join(repoDir, 'scratch.untracked'), 'keep-untracked\n', 'utf8');

  const blocked = await mergeBranchToBase({
    root: wtDir,
    baseBranch: 'main',
    push: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.merged, false);
  assert.equal(blocked.pushed, false);
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localOnlyBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originMainBefore);
  assert.equal(git(wtDir, ['branch', '--show-current']), 'feature/diverged-ignored');
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');

  // Removing only colliding settings.local allows diverged merge while preserving other ignored/untracked files
  rmSync(path.join(repoDir, 'settings.local'));
  const allowed = await mergeBranchToBase({
    root: wtDir,
    baseBranch: 'main',
    push: false,
  });
  assert.equal(allowed.ok, true, allowed.error ?? undefined);
  assert.equal(allowed.merged, true);
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), 'from-feature\n');
  assert.equal(readFileSync(path.join(repoDir, 'local-cache.ignored'), 'utf8'), 'keep-ignored-cache\n');
  assert.equal(readFileSync(path.join(repoDir, 'scratch.untracked'), 'utf8'), 'keep-untracked\n');
});

test('mergeBranchToBase refuses overwriting local gitignored file on diverged 3-way ort merge in single working copy (on main and from another branch) and preserves active branch', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\nother.ignored\n', 'utf8');
  git(repoDir, ['add', '.gitignore']);
  git(repoDir, ['commit', '--no-verify', '-m', 'chore: ignore local files']);

  // Feature branch force-tracks settings.local
  git(repoDir, ['switch', '-c', 'feature/diverged-single']);
  writeFileSync(path.join(repoDir, 'settings.local'), 'from-feature\n', 'utf8');
  git(repoDir, ['add', '-f', 'settings.local']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: track settings.local']);

  // Advance main independently so merge requires 3-way ort
  git(repoDir, ['switch', 'main']);
  writeFileSync(path.join(repoDir, 'base.txt'), 'advance-main\n', 'utf8');
  git(repoDir, ['add', 'base.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: advance main']);
  git(repoDir, ['push', 'origin', 'main']);
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);
  const originMainBefore = git(originDir, ['rev-parse', 'refs/heads/main']);

  // Case A: Single checkout currently on `main` (exact reproduction from review)
  const localMainBytes = 'local-only-on-main\n';
  writeFileSync(path.join(repoDir, 'settings.local'), localMainBytes, 'utf8');
  writeFileSync(path.join(repoDir, 'other.ignored'), 'keep-other-ignored\n', 'utf8');

  const blockedOnMain = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/diverged-single',
    baseBranch: 'main',
    push: true,
  });
  assert.equal(blockedOnMain.ok, false);
  assert.equal(blockedOnMain.merged, false);
  assert.equal(blockedOnMain.pushed, false);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localMainBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originMainBefore);

  // Case B: Single checkout currently on a separate caller branch `helper/active`
  git(repoDir, ['switch', '-c', 'helper/active', 'main']);
  const blockedFromHelper = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/diverged-single',
    baseBranch: 'main',
    push: true,
  });
  assert.equal(blockedFromHelper.ok, false);
  assert.equal(blockedFromHelper.merged, false);
  assert.equal(blockedFromHelper.pushed, false);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'helper/active');
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), localMainBytes);
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), originMainBefore);

  // Removing colliding settings.local while keeping unrelated other.ignored allows diverged merge
  rmSync(path.join(repoDir, 'settings.local'));
  const allowed = await mergeBranchToBase({
    root: repoDir,
    sourceBranch: 'feature/diverged-single',
    baseBranch: 'main',
    push: false,
  });
  assert.equal(allowed.ok, true, allowed.error ?? undefined);
  assert.equal(allowed.merged, true);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(readFileSync(path.join(repoDir, 'settings.local'), 'utf8'), 'from-feature\n');
  assert.equal(readFileSync(path.join(repoDir, 'other.ignored'), 'utf8'), 'keep-other-ignored\n');
});

test('mergeBranchToBase detects diverged 3-way ort collisions across sibling subdirectories when input.root is a repo subdirectory', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  git(repoDir, ['config', 'diff.relative', 'true']);
  mkdirSync(path.join(repoDir, 'packages', 'app'), { recursive: true });
  mkdirSync(path.join(repoDir, 'packages', 'other'), { recursive: true });
  writeFileSync(path.join(repoDir, '.gitignore'), 'packages/other/local-secret.txt\n', 'utf8');
  writeFileSync(path.join(repoDir, 'packages', 'app', 'index.ts'), 'export const v = 1;\n', 'utf8');
  git(repoDir, ['add', '.gitignore', 'packages/app/index.ts']);
  git(repoDir, ['commit', '-m', 'monorepo layout']);
  git(repoDir, ['push', 'origin', 'main']);

  git(repoDir, ['checkout', '-b', 'feature/sub-diverged']);
  writeFileSync(path.join(repoDir, 'packages', 'other', 'local-secret.txt'), 'from-feature-branch\n', 'utf8');
  git(repoDir, ['add', '-f', 'packages/other/local-secret.txt']);
  git(repoDir, ['commit', '-m', 'force-add sibling ignored file']);

  git(repoDir, ['checkout', 'main']);
  writeFileSync(path.join(repoDir, 'packages', 'app', 'index.ts'), 'export const v = 2;\n', 'utf8');
  git(repoDir, ['add', 'packages/app/index.ts']);
  git(repoDir, ['commit', '-m', 'diverge main']);
  git(repoDir, ['push', 'origin', 'main']);

  const siblingSecretPath = path.join(repoDir, 'packages', 'other', 'local-secret.txt');
  mkdirSync(path.dirname(siblingSecretPath), { recursive: true });
  writeFileSync(siblingSecretPath, 'keep-my-sibling-secret\n', 'utf8');
  const mainHeadBefore = git(repoDir, ['rev-parse', 'refs/heads/main']);

  const blocked = await mergeBranchToBase({
    root: path.join(repoDir, 'packages', 'app'),
    sourceBranch: 'feature/sub-diverged',
    baseBranch: 'main',
    push: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.merged, false);
  assert.equal(blocked.pushed, false);
  assert.equal(readFileSync(siblingSecretPath, 'utf8'), 'keep-my-sibling-secret\n');
  assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), mainHeadBefore);
});

for (const separate of [false, true]) {
  for (const directoryRenames of ['conflict', 'true']) {
    const mode = separate ? 'linked worktree' : 'single checkout';
    test(`mergeBranchToBase protects ignored files after directory rename (${mode}, merge.directoryRenames=${directoryRenames})`, async t => {
      const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
      git(repoDir, ['config', 'merge.directoryRenames', directoryRenames]);
      mkdirSync(path.join(repoDir, 'old'));
      writeFileSync(path.join(repoDir, 'old/tracked.txt'), 'tracked\n');
      writeFileSync(path.join(repoDir, '.gitignore'), 'settings.local\n');
      git(repoDir, ['add', 'old', '.gitignore']);
      git(repoDir, ['commit', '-m', 'track original directory']);

      git(repoDir, ['switch', '-c', 'feature']);
      writeFileSync(path.join(repoDir, 'old/settings.local'), 'incoming\n');
      git(repoDir, ['add', '-f', 'old/settings.local']);
      git(repoDir, ['commit', '-m', 'add settings at original path']);
      git(repoDir, ['switch', 'main']);
      git(repoDir, ['mv', 'old', 'new']);
      git(repoDir, ['commit', '-m', 'rename directory on main']);
      git(repoDir, ['push', 'origin', 'main']);
      const before = git(repoDir, ['rev-parse', 'main']);

      const root = separate ? path.join(baseTmp, 'caller') : repoDir;
      if (separate) git(repoDir, ['worktree', 'add', root, 'feature']);
      else git(repoDir, ['switch', '-c', 'helper']);
      const destination = path.join(repoDir, 'new/settings.local');
      const local = Buffer.from([0, 255, 13, 10, 42]);
      writeFileSync(destination, local);

      const input = { root, baseBranch: 'main', sourceBranch: 'feature', push: true };
      const result = await mergeBranchToBase(input);
      assert.equal(result.ok, false);
      assert.equal(result.merged, false);
      assert.equal(result.pushed, false);
      assert.deepEqual(readFileSync(destination), local);
      assert.equal(git(repoDir, ['rev-parse', 'main']), before);
      assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), before);
      assert.equal(git(root, ['branch', '--show-current']), separate ? 'feature' : 'helper');
      assert.equal(git(repoDir, ['branch', '--show-current']), separate ? 'main' : 'helper');
      assert.equal(git(repoDir, ['status', '--porcelain']), '');
      assert.equal(existsSync(path.join(repoDir, '.git/MERGE_HEAD')), false);

      if (directoryRenames === 'true') {
        assert.match(result.error ?? '', /new\/settings\.local/);
        rmSync(destination);
        const retry = await mergeBranchToBase({ ...input, push: false });
        assert.equal(retry.merged, true, retry.error ?? undefined);
        assert.equal(readFileSync(destination, 'utf8'), 'incoming\n');
      } else {
        assert.match(result.error ?? '', /Конфликт слияния/);
      }
    });
  }
}
