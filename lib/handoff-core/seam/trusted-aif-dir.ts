import { lstatSync, realpathSync, statSync } from "node:fs";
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
    const shared = trusted.map(realSharedDir).filter((dir) => dir !== null);
    if (shared.some((dir) => !relative(dir, target))) return null;
    if (!shared.some((dir) => isStrictlyInsideRoot(dir, target))) return null;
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

/** Links inside the external folder are forbidden, and that includes its `config.yaml`, dangling or not. */
export function assertTrustedConfigNotLinked(target: string): void {
  if (lstatSync(resolve(target, "config.yaml"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("config.yaml in the linked .ai-factory folder must not be a symbolic link");
  }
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
