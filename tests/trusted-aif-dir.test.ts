import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import hostEntry from '../src/host.ts';
import plugin from '../src/server.ts';
import { hostContract } from '../src/contract.ts';
import { parseTrustedAifDirs, withTrustedAifDirs } from '../src/project/trusted-aif-setting.ts';
import type { Snapshot } from '../src/model.ts';
import { skills, snapshot, threadRuntime } from './fixtures.ts';

const PLAN = '.ai-factory/plans/demo.md';
const PLAN_TEXT = '# Demo\n\n- [x] 1. First\n- [ ] 2. Second\n';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' });
const linkDir = (target: string, link: string) => fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
function tryLinkFile(target: string, link: string) {
  try { fs.symlinkSync(target, link, 'file'); return true; }
  catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false; throw error; }
}
const tree = (dir: string): string => JSON.stringify((fs.readdirSync(dir, { recursive: true }) as string[]).sort()
  .map(name => [name, fs.lstatSync(path.join(dir, name)).isFile() ? fs.readFileSync(path.join(dir, name), 'utf8') : null]));

/**
 * A checkout whose `.ai-factory` is a link to `shared/app`. The owner allows `shared`, where `shared/neighbour`
 * belongs to another project; `shared-other` only starts with the same name and is not allowed.
 */
function setup(t: test.TestContext, options: { gitignore?: boolean } = {}) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aif-trusted-')));
  const root = path.join(outer, 'app');
  const target = path.join(outer, 'shared', 'app');
  const neighbour = path.join(outer, 'shared', 'neighbour');
  const foreign = path.join(outer, 'shared-other', 'app');
  for (const dir of [root, path.join(target, 'plans'), path.join(neighbour, 'plans'), path.join(foreign, 'plans')]) fs.mkdirSync(dir, { recursive: true });
  const meta = JSON.stringify({ version: '2.21.0', agents: [{ id: 'codex-app', skillsDir: '.agents/skills', installedSkills: skills }] });
  fs.writeFileSync(path.join(root, '.ai-factory.json'), meta);
  if (options.gitignore !== false) fs.writeFileSync(path.join(root, '.gitignore'), '.ai-factory\n');
  fs.writeFileSync(path.join(target, 'config.yaml'), 'language:\n  ui: ru\n');
  fs.writeFileSync(path.join(target, 'DESCRIPTION.md'), 'Trusted description\n');
  fs.writeFileSync(path.join(target, 'plans', 'demo.md'), PLAN_TEXT);
  fs.writeFileSync(path.join(neighbour, 'config.yaml'), 'language:\n  ui: en\n');
  fs.writeFileSync(path.join(neighbour, 'plans', 'demo.md'), '# Neighbour\n\n- [ ] 1. Other\n');
  fs.writeFileSync(path.join(foreign, 'config.yaml'), 'language:\n  ui: en\n');
  fs.writeFileSync(path.join(foreign, 'plans', 'demo.md'), '# Foreign secret\n\n- [ ] 1. Secret\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  const link = path.join(root, '.ai-factory');
  linkDir(target, link);
  const watched: string[] = [];
  const listeners = new Map<string, (event: any) => unknown>();
  const harness = experimental_createHostEntryHarness(hostEntry, {
    experimental_watch: (watch, listener) => {
      watched.push(watch.rootPath); listeners.set(watch.rootPath, listener);
      return { dispose: async () => { watched.splice(watched.indexOf(watch.rootPath), 1); } };
    },
  });
  t.after(async () => {
    await harness.experimental_dispose();
    fs.rmSync(outer, { recursive: true, force: true });
  });
  const call = (method: string, input: object) => harness.experimental_call(method as never, input as never) as Promise<any>;
  const grant = [path.dirname(target)];
  const collect = (trustedAifDirs?: string[], plan = PLAN) => call('collect', { root, target: plan, phase: 'unknown', runtime: 'codex-app',
    sourceRepo: '', checkUpdates: false, upstreamRepo: 'lee-to/ai-factory', upstreamRef: '', ...(trustedAifDirs && { trustedAifDirs }) }) as Promise<Snapshot>;
  const read = (targetPath: string, trustedAifDirs?: string[]) => call('hwaReadTextFile', { projectRoot: root, targetPath, ...(trustedAifDirs && { trustedAifDirs }) });
  const exists = (targetPath: string, trustedAifDirs?: string[]) => call('hwaFileExists', { projectRoot: root, targetPath, ...(trustedAifDirs && { trustedAifDirs }) });
  const writePlan = (planPath: string, trustedAifDirs?: string[]) => call('hwaSyncPlanText',
    { projectRoot: root, isFix: false, planPath, planText: 'WRITTEN', ...(trustedAifDirs && { trustedAifDirs }) });
  return { outer, root, target, neighbour, foreign, link, grant, call, collect, read, exists, writePlan, watched, listeners, signals: () => harness.experimental_getSignals().length };
}
type Env = ReturnType<typeof setup>;

const REFUSED = /не разрешена.*config\.yaml по ней не прочитан.*trustedAifDirs/;
const gitState = (root: string) => [['branch', '--list'], ['worktree', 'list'], ['rev-parse', 'HEAD'], ['status', '--porcelain']].map(args => git(root, ...args).toString());

/** Handoff's git preparation refuses before any git action; the coordinator's two questions get the careful answer. */
async function assertGitRefused(env: Env, trustedAifDirs?: string[], message = REFUSED) {
  const base = { projectRoot: env.root, ...(trustedAifDirs && { trustedAifDirs }) };
  const before = gitState(env.root);
  for (const [method, input] of [
    ['hwaGetProjectConfig', {}],
    ['hwaEnsureFeatureBranch', { taskId: 'task-1', title: 'Feature' }],
    ['hwaEnsureTaskWorktree', { taskId: 'task-1', title: 'Feature', explicitWorktreePath: path.join(env.outer, 'task-worktree') }],
    ['hwaRestorePersistedBranch', { taskId: 'task-1', persistedBranchName: 'main' }],
  ] as const) {
    const result = await env.call(method, { ...base, ...input });
    assert.equal(result.ok, false, method);
    assert.match(result.error.message, message, method);
    assert.ok(result.error.message.length <= 220, method);
  }
  assert.deepEqual(await env.call('hwaProjectUsesSharedBranchIsolation', base), { ok: true, value: true });
  assert.deepEqual(await env.call('hwaProjectSupportsTaskWorktrees', base), { ok: true, value: false });
  assert.deepEqual(gitState(env.root), before);
  assert.equal(fs.existsSync(path.join(env.outer, 'task-worktree')), false);
}

/** Every read refuses and the plan write leaves all external folders untouched. */
async function assertRefused(env: Env, trustedAifDirs?: string[]) {
  const external = () => ['shared', 'shared-other'].map(name => tree(path.join(env.outer, name)));
  const before = external();
  const status = await env.collect(trustedAifDirs);
  assert.equal(status.profile, 'invalid');
  assert.equal(status.target, null);
  assert.deepEqual(status.candidates, []);
  await assert.rejects(env.call('readAifConfig', { root: env.root, ...(trustedAifDirs && { trustedAifDirs }) }), /символической ссылкой/);
  assert.deepEqual(await env.read(PLAN, trustedAifDirs), { ok: true, value: null });
  assert.deepEqual(await env.exists(PLAN, trustedAifDirs), { ok: true, value: false });
  for (const planPath of [PLAN, 'docs/plan.md']) {
    const canonical = await env.call('hwaGetCanonicalPlanPath', { projectRoot: env.root, isFix: false, planPath, ...(trustedAifDirs && { trustedAifDirs }) });
    assert.equal(canonical.ok, false);
    assert.match(canonical.error.message, REFUSED);
  }
  const written = await env.writePlan(PLAN, trustedAifDirs);
  assert.equal(written.ok, false);
  assert.match(written.error.message, REFUSED);
  await assertGitRefused(env, trustedAifDirs);
  assert.deepEqual(external(), before);
}

test('an allowed external .ai-factory is read by the card, the config view and Handoff', async t => {
  const env = setup(t);
  const status = await env.collect(env.grant);
  assert.equal(status.profile, 'upstream');
  assert.equal(status.target?.path, PLAN);
  assert.deepEqual(status.target?.tasks.map(task => task.done), [true, false]);
  assert.equal(status.preparation?.find(step => step.id === 'describe')?.state, 'found');
  assert.match(status.inputsFingerprint ?? '', /^[a-f0-9]{64}$/);

  const config = await env.call('readAifConfig', { root: env.root, trustedAifDirs: env.grant });
  assert.equal(config.exists, true);
  assert.equal(config.config.language.ui, 'ru');

  for (const target of [PLAN, path.join(env.root, PLAN)]) {
    assert.deepEqual(await env.read(target, env.grant), { ok: true, value: PLAN_TEXT });
    assert.deepEqual(await env.exists(target, env.grant), { ok: true, value: true });
  }
  assert.deepEqual(await env.exists('.ai-factory', env.grant), { ok: true, value: true });
  assert.deepEqual(await env.exists('.ai-factory/plans/absent.md', env.grant), { ok: true, value: false });
});

test('a changed plan and an unignored link still produce a usable inputs fingerprint', async t => {
  const env = setup(t, { gitignore: false });
  const first = await env.collect(env.grant);
  assert.match(first.inputsFingerprint ?? '', /^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(env.target, 'plans', 'demo.md'), PLAN_TEXT.replace('[ ]', '[x]'));
  const second = await env.collect(env.grant);
  assert.notEqual(second.inputsFingerprint, first.inputsFingerprint);
  assert.notEqual(second.fingerprint, first.fingerprint);
});

test('Handoff writes its plan into the allowed folder and keeps the link', async t => {
  const env = setup(t);
  for (const planPath of [PLAN, '.ai-factory/plans/nested/new.md']) {
    const result = await env.writePlan(planPath, env.grant);
    assert.deepEqual(result, { ok: true, value: path.join(env.root, planPath) });
    assert.equal(fs.readFileSync(path.join(env.target, planPath.slice('.ai-factory/'.length)), 'utf8'), 'WRITTEN\n');
  }
  assert.equal(fs.lstatSync(env.link).isSymbolicLink(), true);
  assert.equal(tree(env.target).includes('.tmp'), false);
});

test('Handoff writes nothing but plans into the allowed folder', async t => {
  const env = setup(t);
  fs.mkdirSync(path.join(env.target, 'skill-context', 'aif-implement'), { recursive: true });
  fs.writeFileSync(path.join(env.target, 'skill-context', 'aif-implement', 'SKILL.md'), 'shared rules');
  const before = tree(env.target);
  for (const planPath of ['.ai-factory/config.yaml', '.ai-factory/plans/../config.yaml', '.ai-factory/DESCRIPTION.md',
    '.ai-factory/skill-context/aif-implement/SKILL.md', '.ai-factory/plans/demo.yaml']) {
    const result = await env.writePlan(planPath, env.grant);
    assert.equal(result.ok, false, planPath);
    assert.match(result.error.message, /Only plan files/);
  }
  assert.equal(tree(env.target), before);
  for (const planPath of ['.ai-factory/PLAN.md', '.ai-factory/FIX_PLAN.md']) assert.equal((await env.writePlan(planPath, env.grant)).ok, true, planPath);
});

test('without a trusted link a plan path with a backslash is written where it is read from', { skip: process.platform === 'win32' }, async t => {
  const env = setup(t);
  fs.rmSync(env.link);
  const planPath = '.ai-factory\\plans\\z.md';
  assert.equal((await env.writePlan(planPath)).ok, true);
  assert.deepEqual(await env.read(planPath), { ok: true, value: 'WRITTEN\n' });
});

test('without permission a linked .ai-factory is refused', async t => {
  const env = setup(t);
  await assertRefused(env);
  await assertRefused(env, []);
});

test('only a folder strictly inside a shared folder is accepted', async t => {
  const env = setup(t);
  const shared = path.dirname(env.target);
  for (const dirs of [
    [path.join(env.outer, 'shared-other')],
    [path.join(env.outer, 'share')],
    [env.target],
    [path.join(env.target, 'plans')],
    [path.join(env.outer, 'absent')],
    [path.join(env.target, 'config.yaml')],
    [path.parse(env.outer).root],
    ['shared', path.relative(process.cwd(), shared)],
    // A shared folder is never a target, not even through a wider one.
    [env.outer, env.target],
  ]) await assertRefused(env, dirs);
  for (const dirs of [[shared], [shared + path.sep], [env.outer], [path.join(env.outer, 'absent'), path.join(env.outer, 'shared-other'), shared]]) {
    assert.deepEqual(await env.read(PLAN, dirs), { ok: true, value: PLAN_TEXT }, dirs.join());
  }
});

test('a link to the shared folder itself, to its parent or to a folder with the same name prefix is refused', async t => {
  const env = setup(t);
  for (const target of [path.dirname(env.target), env.outer, env.foreign, path.join(env.outer, 'shared-other')]) {
    fs.rmSync(env.link);
    linkDir(target, env.link);
    await assertRefused(env, env.grant);
  }
});

test('".." in the link is resolved before the check', { skip: process.platform === 'win32' }, async t => {
  const env = setup(t);
  fs.rmSync(env.link);
  linkDir('../shared/../shared-other/app', env.link);
  await assertRefused(env, env.grant);
  fs.rmSync(env.link);
  linkDir('../shared/neighbour/../app', env.link);
  assert.deepEqual(await env.read(PLAN, env.grant), { ok: true, value: PLAN_TEXT });
});

test('the shared folder may be configured through a link, which is resolved every time', async t => {
  const env = setup(t);
  const alias = path.join(env.outer, 'alias');
  linkDir(path.dirname(env.target), alias);
  assert.equal((await env.collect([alias])).target?.path, PLAN);
  assert.deepEqual(await env.writePlan(PLAN, [alias]), { ok: true, value: path.join(env.root, PLAN) });
  assert.equal(fs.readFileSync(path.join(env.target, 'plans', 'demo.md'), 'utf8'), 'WRITTEN\n');
  for (const target of [path.join(env.outer, 'shared-other'), path.parse(env.outer).root, path.join(env.outer, 'absent')]) {
    fs.rmSync(alias);
    linkDir(target, alias);
    await assertRefused(env, [alias]);
  }
});

test('a new checkout linked into the shared folder works at once, with the same setting and the same host', async t => {
  const env = setup(t);
  assert.equal((await env.collect(env.grant)).target?.path, PLAN);
  const root = path.join(env.outer, 'new-app');
  const target = path.join(env.outer, 'shared', 'group', 'new-app');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(target, 'plans'), { recursive: true });
  fs.copyFileSync(path.join(env.root, '.ai-factory.json'), path.join(root, '.ai-factory.json'));
  fs.writeFileSync(path.join(target, 'plans', 'new.md'), PLAN_TEXT);
  git(root, 'init', '-q', '-b', 'main');
  linkDir(target, path.join(root, '.ai-factory'));
  const base = { projectRoot: root, trustedAifDirs: env.grant };
  const status = await env.call('collect', { root, target: '.ai-factory/plans/new.md', phase: 'unknown', runtime: 'codex-app',
    sourceRepo: '', checkUpdates: false, upstreamRepo: 'lee-to/ai-factory', upstreamRef: '', trustedAifDirs: env.grant }) as Snapshot;
  assert.equal(status.target?.path, '.ai-factory/plans/new.md');
  assert.equal((await env.call('hwaGetProjectConfig', base)).ok, true);
  assert.equal((await env.call('hwaSyncPlanText', { ...base, isFix: false, planPath: '.ai-factory/plans/new.md', planText: 'NEW' })).ok, true);
  assert.equal(fs.readFileSync(path.join(target, 'plans', 'new.md'), 'utf8'), 'NEW\n');
  assert.deepEqual(await env.read(PLAN, env.grant), { ok: true, value: PLAN_TEXT });
});

test('retargeting the link outside the shared folder revokes access', async t => {
  const env = setup(t);
  assert.deepEqual(await env.read(PLAN, env.grant), { ok: true, value: PLAN_TEXT });
  fs.rmSync(env.link);
  linkDir(env.foreign, env.link);
  await assertRefused(env, env.grant);
  fs.rmSync(env.link);
  linkDir(path.join(env.outer, 'absent'), env.link);
  await assertGitRefused(env, env.grant);
});

for (const [step, moment] of [['mkdirSync', 'before the temporary file'], ['writeFileSync', 'before the rename']] as const) {
  test(`a link swapped to a neighbouring project ${moment} aborts the plan write in both folders`, async t => {
    const env = setup(t);
    const before = [tree(env.target), tree(env.neighbour)];
    const original = fs[step] as (...args: any[]) => unknown;
    let swapped = false;
    const mock = t.mock.method(fs, step, (...args: any[]) => {
      const result = original.apply(fs, args);
      if (!swapped && String(args[0]).startsWith(path.join(env.target, 'plans'))) {
        swapped = true;
        fs.rmSync(env.link);
        linkDir(env.neighbour, env.link);
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      const result = await env.writePlan(PLAN, env.grant);
      assert.equal(swapped, true);
      assert.equal(result.ok, false);
      assert.match(result.error.message, /changed during write/);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual([tree(env.target), tree(env.neighbour)], before);
    // The link leads to an allowed folder again, so the next write goes there.
    assert.equal((await env.writePlan(PLAN, env.grant)).ok, true);
    assert.equal(tree(env.target), before[0]);
    assert.equal(fs.readFileSync(path.join(env.neighbour, 'plans', 'demo.md'), 'utf8'), 'WRITTEN\n');
  });
}

test('git preparation follows the config of an allowed, a regular and a missing .ai-factory', async t => {
  const env = setup(t);
  const config = (prefix: string) => `git:\n  enabled: true\n  base_branch: main\n  create_branches: true\n  branch_prefix: ${prefix}\n`;
  const prepare = async (taskId: string, trustedAifDirs?: string[]) => {
    const base = { projectRoot: env.root, ...(trustedAifDirs && { trustedAifDirs }) };
    assert.deepEqual(await env.call('hwaProjectUsesSharedBranchIsolation', base), { ok: true, value: true });
    assert.deepEqual(await env.call('hwaProjectSupportsTaskWorktrees', base), { ok: true, value: true });
    const result = await env.call('hwaEnsureFeatureBranch', { ...base, taskId, title: 'Feature' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.action, 'created');
    git(env.root, 'switch', '-q', 'main');
    const restored = await env.call('hwaRestorePersistedBranch', { ...base, taskId, persistedBranchName: result.value.branchName });
    assert.deepEqual(restored, { ok: true, value: null });
    git(env.root, 'switch', '-q', 'main');
    const prefix = (await env.call('hwaGetProjectConfig', base)).value.git.branch_prefix;
    assert.ok(result.value.branchName.startsWith(prefix));
    return prefix;
  };
  fs.writeFileSync(path.join(env.target, 'config.yaml'), config('external/'));
  assert.equal(await prepare('task-linked', env.grant), 'external/');
  fs.rmSync(env.link);
  const defaults = await prepare('task-missing');
  fs.mkdirSync(env.link);
  fs.writeFileSync(path.join(env.link, 'config.yaml'), config('own/'));
  assert.equal(await prepare('task-regular'), 'own/');
  assert.notEqual(defaults, 'own/');
});

test('a link moved to a neighbour brings that project\'s config, even when both files have the same time', async t => {
  const env = setup(t);
  const time = new Date('2026-01-01T00:00:00Z');
  const config = (dir: string, prefix: string) => {
    fs.writeFileSync(path.join(dir, 'config.yaml'), `paths:\n  plan: .ai-factory/${prefix}.md\ngit:\n  enabled: ${prefix === 'A'}\n`);
    fs.utimesSync(path.join(dir, 'config.yaml'), time, time);
  };
  config(env.target, 'A');
  config(env.neighbour, 'B');
  const base = { projectRoot: env.root, trustedAifDirs: env.grant };
  const enabled = async () => (await env.call('hwaGetProjectConfig', base)).value.git.enabled;
  assert.equal(await enabled(), true);
  fs.rmSync(env.link);
  linkDir(env.neighbour, env.link);
  assert.equal((await env.writePlan('.ai-factory/A.md', env.grant)).ok, false);
  assert.equal((await env.writePlan('.ai-factory/B.md', env.grant)).ok, true);
  assert.equal(await enabled(), false);
  assert.equal(fs.existsSync(path.join(env.neighbour, 'A.md')), false);
  // The same when the link gives way to an ordinary folder.
  fs.rmSync(env.link);
  fs.mkdirSync(env.link);
  config(env.link, 'A');
  assert.equal(await enabled(), true);
});

test('a link to a folder inside the checkout needs permission too', async t => {
  const env = setup(t);
  const inner = path.join(env.root, 'docs', 'aif');
  fs.cpSync(env.target, inner, { recursive: true });
  fs.rmSync(env.link);
  linkDir(inner, env.link);
  await assertRefused(env);
  for (const target of [path.join(env.root, PLAN), '.ai-factory', 'docs/../.ai-factory/plans/demo.md']) {
    assert.deepEqual(await env.read(target), { ok: true, value: null }, target);
    assert.deepEqual(await env.exists(target), { ok: true, value: false }, target);
  }
  // The folder itself is an ordinary part of the checkout, and so are other links that stay inside it.
  linkDir(inner, path.join(env.root, 'other'));
  for (const target of ['docs/aif/plans/demo.md', 'other/plans/demo.md']) assert.deepEqual(await env.read(target), { ok: true, value: PLAN_TEXT }, target);
  assert.deepEqual(await env.read(PLAN, [path.dirname(inner)]), { ok: true, value: PLAN_TEXT });
});

test('every host method that accepts the shared folders receives them from the server', () => {
  const sent: string[] = [];
  const client = withTrustedAifDirs({ call: (method: any, input: any) => { if (input.trustedAifDirs) sent.push(method); } }, () => ['/a']);
  const accepting = Object.entries(hostContract).filter(([, method]) => 'trustedAifDirs' in ((method.input as any).shape ?? {})).map(([name]) => name);
  for (const name of Object.keys(hostContract)) client.call(name, {});
  assert.ok(accepting.length > 10);
  assert.deepEqual(accepting.filter(name => !sent.includes(name)), []);
});

test('a link inside the shared folder that leads outside is refused', async t => {
  const env = setup(t);
  fs.renameSync(env.target, env.target + '-old');
  linkDir(env.foreign, env.target);
  await assertRefused(env, env.grant);
});

test('links inside the project folder stay forbidden, dangling ones included', async t => {
  const env = setup(t);
  const secret = path.join(env.outer, 'secret.md');
  fs.writeFileSync(secret, 'SECRET\n');
  linkDir(path.join(env.foreign, 'plans'), path.join(env.target, 'linked'));
  linkDir(path.join(env.target, 'plans'), path.join(env.target, 'inner'));
  const paths = ['.ai-factory/linked/demo.md', '.ai-factory/inner/demo.md'];
  if (tryLinkFile(secret, path.join(env.target, 'plans', 'evil.md'))) paths.push('.ai-factory/plans/evil.md');
  const dangling = path.join(env.outer, 'created-by-attack.md');
  if (tryLinkFile(dangling, path.join(env.target, 'plans', 'dangling.md'))) paths.push('.ai-factory/plans/dangling.md');
  const foreignBefore = tree(env.foreign);
  for (const rel of paths) {
    assert.deepEqual(await env.read(rel, env.grant), { ok: true, value: null }, rel);
    assert.deepEqual(await env.exists(rel, env.grant), { ok: true, value: false }, rel);
    const written = await env.writePlan(rel, env.grant);
    assert.equal(written.ok, false, rel);
    assert.match(written.error.message, /must not traverse symbolic links/);
  }
  assert.equal(fs.readFileSync(secret, 'utf8'), 'SECRET\n');
  assert.equal(fs.existsSync(dangling), false);
  assert.equal(tree(env.foreign), foreignBefore);

  // The card reads the folder through the same rules.
  fs.rmSync(path.join(env.target, 'plans'), { recursive: true });
  linkDir(path.join(env.foreign, 'plans'), path.join(env.target, 'plans'));
  const status = await env.collect(env.grant);
  assert.equal(status.profile, 'invalid');
  assert.deepEqual(status.candidates, []);
  if (tryLinkFile(path.join(env.foreign, 'config.yaml'), path.join(env.target, 'config-link'))) {
    fs.renameSync(path.join(env.target, 'config-link'), path.join(env.target, 'config.yaml'));
    await assert.rejects(env.call('readAifConfig', { root: env.root, trustedAifDirs: env.grant }), /config\.yaml является символической ссылкой/);
    await assertGitRefused(env, env.grant, /config\.yaml .* сам является ссылкой/);
    fs.unlinkSync(path.join(env.target, 'plans'));
    fs.mkdirSync(path.join(env.target, 'plans'));
    assert.equal((await env.writePlan(PLAN, env.grant)).ok, false);
    assert.deepEqual(fs.readdirSync(path.join(env.target, 'plans')), []);
  }
});

test('".." in a path never leaves the project folder', async t => {
  const env = setup(t);
  const before = tree(env.neighbour);
  for (const rel of ['.ai-factory/../../shared/neighbour/plans/demo.md', '.ai-factory/../neighbour/plans/demo.md', '../shared/neighbour/plans/demo.md',
    path.join(env.neighbour, 'plans', 'demo.md')]) {
    assert.deepEqual(await env.read(rel, env.grant), { ok: true, value: null }, rel);
    assert.deepEqual(await env.exists(rel, env.grant), { ok: true, value: false }, rel);
    const status = await env.collect(env.grant, rel);
    assert.equal(status.target, null, rel);
  }
  for (const rel of ['../shared/neighbour/plans/demo.md', '.ai-factory/../../shared/neighbour/plans/demo.md']) {
    assert.equal((await env.writePlan(rel, env.grant)).ok, false, rel);
  }
  assert.equal(tree(env.neighbour), before);
});

test('an ordinary .ai-factory directory ignores the permission', async t => {
  const env = setup(t);
  fs.rmSync(env.link);
  fs.cpSync(env.target, env.link, { recursive: true });
  const before = tree(env.target);
  assert.equal((await env.collect(env.grant)).target?.path, PLAN);
  assert.equal((await env.writePlan(PLAN, env.grant)).ok, true);
  assert.equal(fs.readFileSync(path.join(env.root, PLAN), 'utf8'), 'WRITTEN\n');
  assert.equal(tree(env.target), before);
});

test('the config editor and delegation settings never change an allowed external folder', async t => {
  const env = setup(t);
  const choice = { mode: 'bb', providerId: 'codex', model: 'gpt-5.5' };
  const before = tree(env.target);
  const meta = fs.readFileSync(path.join(env.root, '.ai-factory.json'), 'utf8');
  await assert.rejects(env.call('writeAifConfig', { root: env.root, patch: { language: { ui: 'en' } }, trustedAifDirs: env.grant }), /\.ai-factory — ссылка на внешнюю папку/);
  for (const role of ['implement', 'research', 'verify']) {
    await assert.rejects(env.call('setDelegation', { root: env.root, choice, role, trustedAifDirs: env.grant }), /\.ai-factory — ссылка на внешнюю папку/, role);
  }
  assert.equal(tree(env.target), before);
  assert.equal(fs.lstatSync(env.link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(env.root, '.ai-factory.json'), 'utf8'), meta);

  // Nothing to change in the folder: the save succeeds and the link survives.
  assert.equal((await env.call('setDelegation', { root: env.root, choice: { mode: 'self' }, role: 'verify', trustedAifDirs: env.grant })).verify.mode, 'self');
  // A link that leads outside the shared folder, or nowhere, is not replaced with a local copy either.
  for (const target of [path.join(env.outer, 'absent'), env.foreign]) {
    fs.rmSync(env.link);
    linkDir(target, env.link);
    await assert.rejects(env.call('setDelegation', { root: env.root, choice, role: 'verify', trustedAifDirs: env.grant }), /\.ai-factory — ссылка на внешнюю папку/);
    assert.equal(fs.lstatSync(env.link).isSymbolicLink(), true);
  }

  // Without the setting the 0.8.41 behavior stays: a save detaches the link into a local copy.
  await env.call('setDelegation', { root: env.root, choice, role: 'verify' });
  assert.equal(fs.lstatSync(env.link).isSymbolicLink(), false);
});

test('live updates follow the allowed folder', async t => {
  const env = setup(t);
  await env.call('watch', { root: env.root, trustedAifDirs: env.grant });
  assert.deepEqual(env.watched, [env.root, env.target]);
  for (const [index, changed] of [path.join(env.target, 'plans', 'demo.md'), path.join('plans', 'demo.md')].entries()) {
    await env.listeners.get(env.target)!({ kind: 'changed', changes: [{ path: changed, type: 'update' }] });
    assert.equal(env.signals(), index + 1);
  }
  await env.call('unwatch', { root: env.root });
  assert.deepEqual(env.watched, []);
});

test('live updates follow a link that is allowed, moved, taken outside or removed while the card is open', async t => {
  const env = setup(t);
  fs.rmSync(env.link);
  await env.call('watch', { root: env.root });
  assert.deepEqual(env.watched, [env.root]);
  linkDir(env.target, env.link);
  await env.collect();
  assert.deepEqual(env.watched, [env.root]);
  await Promise.all([env.collect(env.grant), env.collect(env.grant)]);
  assert.deepEqual(env.watched, [env.root, env.target]);
  fs.rmSync(env.link);
  linkDir(env.neighbour, env.link);
  await env.collect(env.grant);
  assert.deepEqual(env.watched, [env.root, env.neighbour]);
  await env.listeners.get(env.neighbour)!({ kind: 'changed', changes: [{ path: path.join('plans', 'demo.md'), type: 'update' }] });
  assert.equal(env.signals(), 1);
  fs.rmSync(env.link);
  linkDir(env.foreign, env.link);
  await env.collect(env.grant);
  assert.deepEqual(env.watched, [env.root]);
  await env.call('unwatch', { root: env.root });
  assert.deepEqual(env.watched, []);
});

test('the trustedAifDirs setting is one absolute path per line', () => {
  for (const raw of ['', ' \n\r\n']) assert.deepEqual(parseTrustedAifDirs(raw), { dirs: [], error: null });
  assert.deepEqual(parseTrustedAifDirs('/work/shared/aif'), { dirs: ['/work/shared/aif'], error: null });
  assert.deepEqual(parseTrustedAifDirs('\n  /work/shared/my folder/ \r\n\r\nD:\\shared\\aif\n\\\\server\\share\\aif\n'),
    { dirs: ['/work/shared/my folder/', 'D:\\shared\\aif', '\\\\server\\share\\aif'], error: null });
  for (const [line, problem] of [
    ['relative/dir', /абсолютный путь/], ['~/aif', /абсолютный путь/], ['"/work/aif"', /абсолютный путь/], ['{"/work/app":"/work/aif"}', /абсолютный путь/],
    ['C:aif', /абсолютный путь/], ['/work/\0aif', /абсолютный путь/], ['/work/aif/../..', /«\.\.»/], ['/work/./aif', /«\.\.»/], ['C:\\aif\\..', /«\.\.»/],
    ['/', /корень диска/], ['//', /корень диска/], ['C:\\', /корень диска/], ['C:/', /корень диска/], ['\\\\server\\share', /корень диска/], ['\\\\server\\share\\', /корень диска/],
    ['/' + 'a'.repeat(4096), /длиннее/],
  ] as const) {
    // The good line next to the wrong one grants nothing either.
    const { dirs, error } = parseTrustedAifDirs('/work/shared/aif\n' + line);
    assert.deepEqual(dirs, [], line);
    assert.match(error ?? '', problem, line);
    assert.match(error ?? '', /^Строка 2: /, line);
  }
  assert.equal(parseTrustedAifDirs(Array(100).fill('/work/aif').join('\n')).dirs.length, 100);
  assert.match(parseTrustedAifDirs(Array(101).fill('/work/aif').join('\n')).error ?? '', /больше 100/);
});

async function setupServer(settings?: Record<string, string>) {
  const inputs: { method: string; input: any }[] = [];
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true, settings,
    sdk: {
      providers: { list: async () => [] as any },
      threads: {
        get: async () => makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
        events: { list: async () => [] }, output: async () => ({ output: null }), interactions: { list: async () => [] as any },
      },
      environments: { get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      inputs.push({ method, input: structuredClone(input) });
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'collect') return snapshot({ diagnostics: [(input as any).trustedAifDirs ? 'external' : 'local'] });
      throw new Error(`Unexpected host RPC method in test stub: ${method}`);
    },
  });
  await plugin(h.bb);
  const status = async () => (await h.harness.behavior.callRpc('status', { threadId: 'thr_test' }) as Snapshot).diagnostics;
  const last = () => inputs.filter(entry => entry.method === 'collect').at(-1)!.input;
  return { h, inputs, status, last };
}

test('the server passes the setting to the host and never serves a snapshot from before its change', async () => {
  const { h, status, last } = await setupServer();
  try {
    assert.deepEqual(await status(), ['local']);
    assert.equal('trustedAifDirs' in last(), false);
    await h.harness.behavior.setSettings({ trustedAifDirs: '/shared\n/other' });
    assert.deepEqual(await status(), ['external']);
    assert.deepEqual(last().trustedAifDirs, ['/shared', '/other']);
    await h.harness.behavior.setSettings({ trustedAifDirs: '' });
    assert.deepEqual(await status(), ['local']);
    for (const [value, problem] of [['/shared\n/', /Строка 2: корень диска/], ['shared', /Строка 1: нужен абсолютный путь/]] as const) {
      await assert.rejects(h.harness.behavior.setSettings({ trustedAifDirs: value }), problem);
    }
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a broken stored setting allows nothing', async () => {
  const { h, status, last } = await setupServer({ trustedAifDirs: '/shared\nother' });
  try {
    assert.deepEqual(await status(), ['local']);
    assert.equal('trustedAifDirs' in last(), false);
  } finally { await h.harness.lifecycle.dispose(); }
});
