import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, writeFile, readFile, unlink, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const exec = promisify(execFile);
const marker = "rsi-workflow-temporary-worktree";

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (error) {
    const e = error as Error & { stderr?: string; stdout?: string };
    throw new Error(
      `git ${args[0]} failed: ${
        e.stderr?.trim() || e.stdout?.trim() || e.message
      }`
    );
  }
}

async function branchRef(root: string, branch: string): Promise<string> {
  if (!branch || branch.startsWith("-") || branch.startsWith("refs/"))
    throw new Error("Expected a local branch name");
  await git(root, "check-ref-format", "--branch", branch);
  return `refs/heads/${branch}`;
}

async function commit(root: string, rev: string): Promise<string> {
  if (!rev || rev.startsWith("-")) throw new Error("Invalid commit");
  return git(
    root,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${rev}^{commit}`
  );
}

async function ancestor(
  root: string,
  base: string,
  tip: string
): Promise<boolean> {
  try {
    await exec("git", ["merge-base", "--is-ancestor", base, tip], {
      cwd: root,
    });
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

async function clean(dir: string, ignored = true): Promise<void> {
  if (
    await git(
      dir,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      ...(ignored ? ["--ignored"] : [])
    )
  ) {
    throw new Error("Worktree is not clean");
  }
}

/** Resolve an explicitly named local branch to its commit. */
export async function stable(root: string, branch: string): Promise<string> {
  return commit(root, await branchRef(root, branch));
}

/** Create a plugin-owned worktree, optionally on a new branch. */
export async function checkout(
  root: string,
  dir: string,
  base: string,
  branch?: string
): Promise<void> {
  const oid = await commit(root, base);
  if (branch !== undefined) await branchRef(root, branch);
  const path = resolve(dir);
  await git(
    root,
    "worktree",
    "add",
    ...(branch === undefined ? ["--detach"] : ["-b", branch]),
    "--",
    path,
    oid
  );
  try {
    const gitDir = await git(path, "rev-parse", "--absolute-git-dir");
    await writeFile(join(gitDir, marker), await realpath(path), { flag: "wx" });
  } catch (error) {
    // Do not force removal if anything appeared in the new worktree.
    try {
      await git(root, "worktree", "remove", "--", path);
    } catch {
      /* preserve data */
    }
    throw error;
  }
}

/** Validate and resolve a clean committed delivery on the expected branch. */
export async function delivery(
  dir: string,
  base: string,
  branch: string
): Promise<string> {
  const ref = await branchRef(dir, branch);
  const current = await git(dir, "symbolic-ref", "-q", "HEAD");
  if (current !== ref)
    throw new Error("Worktree is not on the delivery branch");
  await clean(dir, false);
  const tip = await commit(dir, "HEAD");
  const parent = await commit(dir, base);
  if (!(await ancestor(dir, parent, tip)))
    throw new Error("Delivery is not a descendant of base");
  return tip;
}

/** Construct a candidate without moving any ref or changing a worktree. */
export async function candidate(
  root: string,
  base: string,
  tip: string
): Promise<string> {
  const left = await commit(root, base);
  const right = await commit(root, tip);
  if (await ancestor(root, left, right)) return right;
  if (await ancestor(root, right, left)) return left;
  const tree = (
    await git(root, "merge-tree", "--write-tree", left, right)
  ).split("\n")[0];
  return git(
    root,
    "commit-tree",
    tree,
    "-p",
    left,
    "-p",
    right,
    "-m",
    "Merge delivery candidate"
  );
}

/** Advance an unchecked-out local branch with compare-and-swap semantics. */
export async function promote(
  root: string,
  branch: string,
  base: string,
  next: string
): Promise<void> {
  const ref = await branchRef(root, branch);
  const old = await commit(root, base);
  const target = await commit(root, next);
  if (!(await ancestor(root, old, target)))
    throw new Error("Promotion must be a descendant of base");
  const entries = await git(root, "worktree", "list", "--porcelain", "-z");
  if (entries.split("\0").includes(`branch ${ref}`))
    throw new Error("Branch is checked out in a worktree");
  await git(root, "update-ref", ref, target, old);
}

/** Remove only a clean worktree created by checkout; never force removal. */
export async function cleanup(root: string, dir: string): Promise<void> {
  const path = await realpath(dir);
  const list = await git(root, "worktree", "list", "--porcelain", "-z");
  if (!list.split("\0").includes(`worktree ${path}`))
    throw new Error("Not a worktree of this repository");
  const gitDir = await git(path, "rev-parse", "--absolute-git-dir");
  const markerPath = join(gitDir, marker);
  let owner: string;
  try {
    owner = await readFile(markerPath, "utf8");
  } catch {
    throw new Error("Not a plugin temporary worktree");
  }
  if (owner !== path) throw new Error("Not a plugin temporary worktree");
  await clean(path);
  await git(root, "worktree", "remove", "--", path);
  // Git normally removes the administrative directory itself.
  await unlink(markerPath).catch(() => {});
}

export async function assertTested(dir: string, oid: string) {
  if (
    (await commit(dir, "HEAD")) !== oid ||
    (await git(dir, "status", "--porcelain", "--untracked-files=no"))
  )
    throw new Error("测试工作树版本或受控文件被修改");
}
export async function assertAvailable(root: string, branch: string) {
  const ref = await branchRef(root, branch);
  if (
    (await git(root, "worktree", "list", "--porcelain", "-z"))
      .split("\0")
      .includes(`branch ${ref}`)
  )
    throw new Error("演进分支已检出，请选择独立的未检出本地分支");
}

// A linked worktree shares refs with the project. A private repository instead
// lets experiments use Git locally without giving ordinary Git commands a path
// to write project branches. Fetch one commit without configuring a remote.
export async function experiment(root: string, dir: string, base: string) {
  await git(root, "init", "--quiet", "--", dir);
  await git(
    dir,
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--",
    root,
    base
  );
  await git(dir, "checkout", "--quiet", "--detach", base);
}
export async function cleanupExperiment(dir: string, base: string) {
  await assertTested(dir, base);
  await clean(dir);
  if (await git(dir, "for-each-ref", "--format=%(refname)"))
    throw new Error("实验目录中有额外引用");
  await rm(dir, { recursive: true });
}

export async function sameTree(root: string, left: string, right: string) {
  const [a, b] = await Promise.all(
    [left, right].map((oid) =>
      git(root, "rev-parse", "--verify", "--end-of-options", `${oid}^{tree}`)
    )
  );
  return a === b;
}
