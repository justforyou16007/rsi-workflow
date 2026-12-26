import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

// Resolve symlinks in the existing prefix without creating the missing suffix.
async function resolveDirectory(path: string): Promise<string> {
  // lstat sees dangling links, so realpath rejects them instead of treating them as missing.
  if ((await exists(path)) || dirname(path) === path) return realpath(path);
  return join(await resolveDirectory(dirname(path)), basename(path));
}

function rejectInsideProject(path: string, project: string): void {
  const rel = relative(project, path);
  if (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  ) {
    throw new Error("Agent 工作根目录必须位于项目外");
  }
}

/** Create only the custom parent directories; Git owns creation of the task cwd. */
export async function taskDirectory(
  setting: string,
  root: string,
  family: string
): Promise<string> {
  const value = setting.trim();
  let parent = tmpdir();
  if (value) {
    if (!value.startsWith("~/") && !isAbsolute(value)) {
      throw new Error("Agent 工作根目录必须是绝对路径或以 ~/ 开头");
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(family)) {
      throw new Error("Invalid agent work family");
    }

    const configured = value.startsWith("~/")
      ? resolve(homedir(), `./${value.slice(2)}`)
      : resolve(value);
    const project = await realpath(root);
    rejectInsideProject(configured, resolve(root));
    rejectInsideProject(configured, project);
    const base = await resolveDirectory(configured);
    rejectInsideProject(base, project);

    const projectKey = createHash("sha256").update(project).digest("hex");
    parent = join(base, projectKey, family);
    const resolvedParent = await resolveDirectory(parent);
    rejectInsideProject(resolvedParent, project);
    if (resolvedParent !== parent) {
      throw new Error(
        "Agent work project and family directories must not be symlinks"
      );
    }
    await mkdir(parent, { recursive: true });
    if ((await realpath(parent)) !== parent) {
      throw new Error("Agent work directory changed while preparing it");
    }
  }

  for (;;) {
    const cwd = join(parent, `rsi-${randomUUID()}`);
    if (!(await exists(cwd))) return cwd;
  }
}
