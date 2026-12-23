import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidate,
  checkout,
  cleanup,
  delivery,
  promote,
  stable,
} from "../server/evolution/git.js";

let home: string;
let root: string;
let base: string;
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "evolution-git-"));
  root = join(home, "repo");
  git(home, "init", "-b", "main", root);
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  await writeFile(join(root, "initial"), "initial");
  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  base = git(root, "rev-parse", "HEAD");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("evolution git", () => {
  it("resolves only explicit local branches", async () => {
    expect(await stable(root, "main")).toBe(base);
    await expect(stable(root, "HEAD")).rejects.toThrow();
    await expect(stable(root, "refs/heads/main")).rejects.toThrow();
  });

  it("creates and validates a named delivery, then cleans it up", async () => {
    const dir = join(home, "worker");
    await checkout(root, dir, base, "worker");
    await writeFile(join(dir, "new"), "work");
    await expect(delivery(dir, base, "worker")).rejects.toThrow(/clean/);
    await expect(cleanup(root, dir)).rejects.toThrow(/clean/);
    git(dir, "add", ".");
    git(dir, "commit", "-m", "work");
    const tip = git(dir, "rev-parse", "HEAD");
    expect(await delivery(dir, base, "worker")).toBe(tip);
    await expect(delivery(dir, base, "main")).rejects.toThrow();
    expect(await candidate(root, base, tip)).toBe(tip);
    await cleanup(root, dir);
  });

  it("creates detached worktrees and refuses non-plugin worktrees", async () => {
    const dir = join(home, "detached");
    await checkout(root, dir, base);
    expect(git(dir, "rev-parse", "HEAD")).toBe(base);
    await expect(delivery(dir, base, "main")).rejects.toThrow();
    await expect(cleanup(root, root)).rejects.toThrow();
    await cleanup(root, dir);
  });

  it("merges divergent commits without moving refs and rejects conflicts", async () => {
    const dir = join(home, "worker");
    await checkout(root, dir, base, "worker");
    await writeFile(join(dir, "worker"), "worker");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "worker");
    const tip = git(dir, "rev-parse", "HEAD");
    await writeFile(join(root, "main"), "main");
    git(root, "add", ".");
    git(root, "commit", "-m", "main");
    const main = git(root, "rev-parse", "HEAD");
    const merged = await candidate(root, main, tip);
    expect(git(root, "show", "-s", "--format=%P", merged)).toBe(
      `${main} ${tip}`
    );
    expect(await stable(root, "main")).toBe(main);
    await writeFile(join(root, "initial"), "main");
    git(root, "add", ".");
    git(root, "commit", "-m", "main conflict");
    await writeFile(join(dir, "initial"), "worker");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "worker conflict");
    await expect(candidate(root, "main", "worker")).rejects.toThrow();
    await cleanup(root, dir);
  });

  it("promotes only unchecked-out branches with an expected old commit", async () => {
    const dir = join(home, "worker");
    await checkout(root, dir, base, "worker");
    await writeFile(join(dir, "new"), "work");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "work");
    const tip = git(dir, "rev-parse", "HEAD");
    await expect(promote(root, "main", base, tip)).rejects.toThrow(
      /checked out/
    );
    git(root, "branch", "target", base);
    await promote(root, "target", base, tip);
    expect(await stable(root, "target")).toBe(tip);
    await expect(promote(root, "target", base, tip)).rejects.toThrow();
    await expect(promote(root, "target", tip, base)).rejects.toThrow(
      /descendant/
    );
    await cleanup(root, dir);
  });
});
