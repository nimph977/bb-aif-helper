import { posix, win32 } from 'node:path';

const MAX_DIRS = 100;
const MAX_PATH = 4096;

// The folders belong to the host of the checkout, which may run another OS than the BB server.
function lineProblem(dir: string): string | null {
  const flavor = dir.startsWith('/') ? posix : /^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir) ? win32 : null;
  if (!flavor || dir.includes('\0')) return 'нужен абсолютный путь к общей папке, без кавычек';
  if (dir.length > MAX_PATH) return `путь длиннее ${MAX_PATH} символов`;
  if (dir.split(flavor === posix ? '/' : /[\\/]/).some(part => part === '.' || part === '..')) return 'путь не должен содержать «.» и «..»';
  const normal = flavor.normalize(dir);
  return flavor.parse(normal).root === normal ? 'корень диска указать нельзя, нужна папка в нём' : null;
}

/** Shared folders from the `trustedAifDirs` setting, one path per line. One wrong line allows nothing, so a typo never grants access. */
export function parseTrustedAifDirs(raw: string): { dirs: string[]; error: string | null } {
  const lines = raw.split(/\r?\n/).map((line, index) => ({ dir: line.trim(), number: index + 1 })).filter(line => line.dir);
  if (lines.length > MAX_DIRS) return { dirs: [], error: `Общих папок больше ${MAX_DIRS}.` };
  for (const { dir, number } of lines) {
    const problem = lineProblem(dir);
    if (problem) return { dirs: [], error: `Строка ${number}: ${problem}.` };
  }
  return { dirs: lines.map(line => line.dir), error: null };
}

// Host methods that touch `.ai-factory`, read its config or look for skills; the rest have strict inputs and never receive the folders.
const METHODS = new Set<PropertyKey>(['resolveSkillFile', 'collect', 'delegation', 'setDelegation', 'readAifConfig', 'writeAifConfig', 'watch',
  'hwaGetProjectConfig', 'hwaGetCanonicalPlanPath', 'hwaSyncPlanText', 'hwaFileExists', 'hwaReadTextFile',
  'hwaProjectUsesSharedBranchIsolation', 'hwaProjectSupportsTaskWorktrees', 'hwaEnsureFeatureBranch', 'hwaRestorePersistedBranch', 'hwaEnsureTaskWorktree']);

/** Adds the owner's current shared folders to every host call that needs them, including calls made by handoff-core. */
export function withTrustedAifDirs<T extends { call: (...args: any[]) => unknown }>(client: T, current: () => string[]): T {
  const call = (method: PropertyKey, input: object, ...rest: unknown[]) => {
    const trustedAifDirs = current();
    return client.call(method, trustedAifDirs.length && METHODS.has(method) ? { ...input, trustedAifDirs } : input, ...rest);
  };
  return new Proxy(client, {
    get(target, key) {
      if (key === 'call') return call;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
