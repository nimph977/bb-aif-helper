import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";

export const AIF_DIR = ".ai-factory";

/** Shared folders from the plugin settings, as the owner typed them. */
export type TrustedAifDirs = readonly string[] | undefined;

export function isStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (!rel || rel === ".") return false;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}

/** The canonical path of a shared folder, or null when it is absent or is a whole disk: that allows nothing. */
function realSharedDir(dir: string): string | null {
  if (!isAbsolute(dir)) return null;
  try {
    const real = realpathSync.native(dir);
    return parse(real).root !== real && statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** True when a canonical path lies strictly inside a shared folder; a shared folder itself never counts. */
export function isInsideSharedDir(realTarget: string, trusted: TrustedAifDirs): boolean {
  const shared = (trusted ?? []).map(realSharedDir).filter((dir) => dir !== null);
  return shared.every((dir) => relative(dir, realTarget)) && shared.some((dir) => isStrictlyInsideRoot(dir, realTarget));
}

/**
 * The folder behind a linked `<realRoot>/.ai-factory`, or null when the owner has not allowed it: its
 * canonical path must lie strictly inside one of the shared folders, and a shared folder itself is
 * never a target. The shared folders come from the plugin settings with every call and are never read
 * from the repository; both sides are resolved again every time.
 *
 * Callers must work under the returned path instead of going back through the link: replacing the
 * link afterwards then cannot redirect the operation.
 */
export function resolveTrustedAifDir(realRoot: string, trusted: TrustedAifDirs): string | null {
  if (!trusted?.length) return null;
  const link = resolve(realRoot, AIF_DIR);
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    // The native call also restores the letter case, so a path typed in another case still matches on macOS and Windows.
    const target = realpathSync.native(link);
    if (!isInsideSharedDir(target, trusted)) return null;
    return statSync(target).isDirectory() ? target : null;
  } catch {
    return null;
  }
}

/**
 * Split a path relative to `realRoot` into the folder that symlink checks start from and the
 * segments left to check. Only a trusted `.ai-factory` link moves the base outside the checkout;
 * in every other case the link itself stays among the segments and is rejected by the caller.
 */
export function locateAifPath(
  realRoot: string,
  relPath: string,
  trusted: TrustedAifDirs,
): { base: string; segments: string[]; trusted: boolean } {
  const segments = relPath.split(/[\\/]+/);
  const target = segments[0] === AIF_DIR ? resolveTrustedAifDir(realRoot, trusted) : null;
  return target
    ? { base: target, segments: segments.slice(1), trusted: true }
    : { base: realRoot, segments, trusted: false };
}

/** Crosses the host RPC as the error name, so the server can tell this refusal from any other config error. */
export const AIF_CONFIG_REFUSED = "AifConfigRefusedError";

/** Shown to the owner as is, in the card and as the pause reason. */
export const AIF_LINK_REFUSED =
  "Ссылка .ai-factory в этой рабочей копии не разрешена, поэтому config.yaml по ней не прочитан. Она должна вести внутрь общей папки из настройки плагина trustedAifDirs. Другой вариант — обычная папка вместо ссылки.";

function refuse(message: string): never {
  const error = new Error(message);
  error.name = AIF_CONFIG_REFUSED;
  throw error;
}

function isAifLink(realRoot: string): boolean {
  return lstatSync(resolve(realRoot, AIF_DIR), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** True when `.ai-factory` is a link, wherever it points, that the owner has not allowed for this checkout. */
export function isRefusedAifLink(realRoot: string, trusted: TrustedAifDirs): boolean {
  return isAifLink(realRoot) && !resolveTrustedAifDir(realRoot, trusted);
}

/**
 * Must run before handoff-core reads `.ai-factory/config.yaml`: the core opens it by path and would
 * follow the link. A regular folder, a missing one and a missing checkout are left to the core.
 * Returns the external folder the config will come from, or null when `.ai-factory` is not a link.
 */
export function assertAifConfigAllowed(root: string, trusted: TrustedAifDirs): string | null {
  if (!existsSync(root)) return null;
  const realRoot = realpathSync(root);
  if (!isAifLink(realRoot)) return null;
  const target = resolveTrustedAifDir(realRoot, trusted);
  if (!target) refuse(AIF_LINK_REFUSED);
  if (lstatSync(resolve(target, "config.yaml"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    refuse("Файл config.yaml в папке, на которую ведёт .ai-factory, сам является ссылкой. Замените его обычным файлом.");
  }
  return target;
}

/**
 * True when `.ai-factory` is a link, wherever it points now, and the owner uses shared folders: the link
 * is there on purpose, so settings are neither written through it nor saved by replacing it with a copy.
 */
export function keepsAifLink(root: string, trusted: TrustedAifDirs): boolean {
  if (!trusted?.length) return false;
  try {
    return lstatSync(resolve(realpathSync(root), AIF_DIR)).isSymbolicLink();
  } catch {
    return false;
  }
}
