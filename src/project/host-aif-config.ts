import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  applyAifConfigYamlPatch,
  DEFAULT_AIF_PROJECT_CONFIG,
  isUntouchedDefaultAifConfigYaml,
  parseAifProjectConfig,
  type AifProjectConfigHostResult,
  type AifProjectConfigPatch,
} from './aif-config.ts';
import { keepsAifLink, resolveTrustedAifDir, type TrustedAifDirs } from '../../lib/handoff-core/seam/trusted-aif-dir.ts';

const exec = promisify(execFile);
const CONFIG_REL = '.ai-factory/config.yaml';
const writeQueues = new Map<string, Promise<unknown>>();

function physicalConfigLockKey(configPath: string): string {
  const resolved = path.resolve(configPath);
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? resolved.toLowerCase()
    : resolved;
}

async function serializeConfigWrite<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const key = physicalConfigLockKey(configPath);
  const current = (writeQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  writeQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (writeQueues.get(key) === current) writeQueues.delete(key);
  }
}

async function gitExitCode(root: string, args: string[]): Promise<number | null> {
  try {
    await exec(
      'git',
      ['--no-optional-locks', '-c', `safe.directory=${root.replaceAll('\\', '/')}`, '-c', 'core.fsmonitor=false', '-C', root, ...args],
      { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true },
    );
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
    return typeof code === 'number' ? code : null;
  }
}

async function resolveSafeConfigPath(rawRoot: string, trusted?: TrustedAifDirs): Promise<{ root: string; configPath: string }> {
  const root = await realpath(rawRoot);
  const st = await stat(root);
  if (!st.isDirectory()) throw new Error('Рабочая папка недоступна.');
  const trustedDir = resolveTrustedAifDir(root, trusted);
  const aifDir = trustedDir ?? path.join(root, '.ai-factory');
  const dirStat = await lstat(aifDir).catch(() => null);
  if (dirStat?.isSymbolicLink()) {
    throw new Error('Каталог .ai-factory является символической ссылкой.');
  }
  const configPath = path.join(aifDir, 'config.yaml');
  const fileStat = await lstat(configPath).catch(() => null);
  if (fileStat?.isSymbolicLink()) {
    throw new Error('Файл .ai-factory/config.yaml является символической ссылкой.');
  }
  return { root, configPath };
}

async function detectGitFileState(root: string): Promise<{ trackedInGit: boolean | null; gitIgnored: boolean }> {
  const inside = await gitExitCode(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 0) return { trackedInGit: null, gitIgnored: false };
  const [trackedCode, ignoredCode] = await Promise.all([
    gitExitCode(root, ['ls-files', '--error-unmatch', '--', CONFIG_REL]),
    gitExitCode(root, ['check-ignore', '-q', '--', CONFIG_REL]),
  ]);
  const trackedInGit = trackedCode === 0 ? true : trackedCode === 1 ? false : null;
  const gitIgnored = trackedInGit === false && ignoredCode === 0;
  return { trackedInGit, gitIgnored };
}

export interface WriteAifProjectConfigOptions {
  onlyIfUntouchedDefault?: boolean;
  expectedRawSha256?: string | null;
  trustedAifDirs?: TrustedAifDirs;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function readAifProjectConfigHost(rawRoot: string, trusted?: TrustedAifDirs): Promise<AifProjectConfigHostResult> {
  const { root, configPath } = await resolveSafeConfigPath(rawRoot, trusted);
  const [metaStat, gitState] = await Promise.all([
    stat(path.join(root, '.ai-factory.json')).then(s => s.isFile(), () => false),
    detectGitFileState(root),
  ]);

  let rawText: string | null = null;
  try {
    const st = await stat(configPath);
    if (!st.isFile() || st.size > 1024 * 1024) {
      return {
        exists: true,
        configured: metaStat,
        ...gitState,
        untouchedDefault: false,
        rawSha256: null,
        config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
        error: 'Файл .ai-factory/config.yaml недоступен или превышает 1 MiB.',
      };
    }
    rawText = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (rawText === null) {
    return {
      exists: false,
      configured: metaStat,
      ...gitState,
      untouchedDefault: true,
      rawSha256: null,
      config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
      error: null,
    };
  }

  const parsed = parseAifProjectConfig(rawText);
  return {
    exists: true,
    configured: metaStat,
    ...gitState,
    untouchedDefault: parsed.error === null && isUntouchedDefaultAifConfigYaml(rawText),
    rawSha256: sha256Text(rawText),
    config: parsed.config,
    error: parsed.error,
  };
}

export async function writeAifProjectConfigHost(
  rawRoot: string,
  patch: AifProjectConfigPatch,
  options?: WriteAifProjectConfigOptions,
): Promise<AifProjectConfigHostResult> {
  // The external folder may serve several checkouts: the editor of one of them only reads it.
  if (keepsAifLink(rawRoot, options?.trustedAifDirs)) {
    throw new Error('В этой рабочей копии .ai-factory — ссылка на внешнюю папку, плагин её настройки не меняет: измените config.yaml в самой внешней папке.');
  }
  const { root, configPath } = await resolveSafeConfigPath(rawRoot);
  return serializeConfigWrite(configPath, async () => {
    const verified = await resolveSafeConfigPath(root);
    const aifDir = path.dirname(verified.configPath);

    const readCurrentRaw = async (): Promise<{
      raw: string | null;
      oversized: boolean;
    }> => {
      try {
        const st = await stat(verified.configPath);
        if (!st.isFile() || st.size > 1024 * 1024) {
          return { raw: null, oversized: true };
        }
        return { raw: await readFile(verified.configPath, 'utf8'), oversized: false };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { raw: null, oversized: false };
        }
        throw error;
      }
    };

    let current: string | null = null;
    let guardedSha256: string | null = null;

    if (options?.onlyIfUntouchedDefault) {
      // Run slow git inspection FIRST, then read the file immediately before validation and write
      // so external edits occurring during git inspection are always detected.
      const [metaStat, gitState] = await Promise.all([
        stat(path.join(verified.root, '.ai-factory.json')).then(s => s.isFile(), () => false),
        detectGitFileState(verified.root),
      ]);
      const snap = await readCurrentRaw();
      if (snap.oversized) {
        return {
          exists: true,
          configured: metaStat,
          ...gitState,
          untouchedDefault: false,
          rawSha256: null,
          skippedProtected: true,
          config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
          error: 'Файл .ai-factory/config.yaml недоступен или превышает 1 MiB.',
        };
      }
      current = snap.raw;
      guardedSha256 = current === null ? null : sha256Text(current);
      const parsedCurrent = current === null
        ? { config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG), error: null }
        : parseAifProjectConfig(current);
      const currentUntouched =
        current === null
          ? true
          : parsedCurrent.error === null && isUntouchedDefaultAifConfigYaml(current);
      const versionMismatch =
        options.expectedRawSha256 !== undefined && guardedSha256 !== options.expectedRawSha256;
      const isProtected =
        gitState.trackedInGit !== false ||
        parsedCurrent.error !== null ||
        !currentUntouched ||
        versionMismatch;
      if (isProtected) {
        return {
          exists: current !== null,
          configured: metaStat,
          ...gitState,
          untouchedDefault: currentUntouched,
          rawSha256: guardedSha256,
          skippedProtected: true,
          config: parsedCurrent.config,
          error: parsedCurrent.error,
        };
      }
    } else {
      const snap = await readCurrentRaw();
      if (snap.oversized) {
        throw new Error('Файл .ai-factory/config.yaml недоступен или превышает 1 MiB.');
      }
      current = snap.raw;
    }

    await mkdir(aifDir, { recursive: true });
    const next = applyAifConfigYamlPatch(current ?? '', patch);
    const tmp = path.join(aifDir, `.config.yaml.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, next, 'utf8');
      if (options?.onlyIfUntouchedDefault) {
        // Re-check BOTH git tracking status AND raw file contents immediately before atomic rename
        // so `git add` or an external edit occurring during temp-file creation aborts safely.
        const beforeRenameGit = await detectGitFileState(verified.root);
        const beforeRename = await readCurrentRaw();
        const beforeRenameSha = beforeRename.oversized
          ? '__oversized__'
          : beforeRename.raw === null
            ? null
            : sha256Text(beforeRename.raw);
        if (beforeRenameGit.trackedInGit !== false || beforeRenameSha !== guardedSha256) {
          await unlink(tmp).catch(() => {});
          const latest = await readAifProjectConfigHost(verified.root);
          return { ...latest, skippedProtected: true };
        }
      }
      await rename(tmp, verified.configPath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }

    return readAifProjectConfigHost(verified.root);
  });
}
