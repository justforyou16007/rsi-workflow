import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { taskDirectory } from "../server/evolution/workdir.js";
import { rsiSettingsSchema } from "../shared/settings.js";

let fixture: string;
let project: string;

beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "rsi-workdir-test-"));
  const path = join(fixture, "project");
  await mkdir(path);
  project = await realpath(path);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
});

it("defaults to the original temporary path without creating a directory", async () => {
  expect(rsiSettingsSchema.parse({}).agentWorkRoot).toBe("");
  const cwd = await taskDirectory(" \t", project, "producers");
  expect(dirname(cwd)).toBe(tmpdir());
  expect(basename(cwd)).toMatch(/^rsi-[\da-f-]{36}$/);
  await expect(lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
});

it("creates only parents, grouping unique task paths by project and family", async () => {
  const base = join(fixture, "project-work", "nested");
  const otherProject = join(fixture, "other", "project");
  await mkdir(otherProject, { recursive: true });
  const [first, second, otherFamily, other] = await Promise.all([
    taskDirectory(base, project, "producers"),
    taskDirectory(base, project, "producers"),
    taskDirectory(base, project, "verifiers"),
    taskDirectory(base, otherProject, "producers"),
  ]);
  expect(new Set([first, second, otherFamily, other]).size).toBe(4);
  expect(dirname(first)).toBe(dirname(second));
  expect(dirname(dirname(first))).toBe(dirname(dirname(otherFamily)));
  expect(dirname(dirname(first))).not.toBe(dirname(dirname(other)));
  expect(dirname(dirname(dirname(first)))).toBe(await realpath(base));
  expect(basename(dirname(first))).toBe("producers");
  expect(basename(dirname(otherFamily))).toBe("verifiers");
  for (const cwd of [first, second, otherFamily, other]) {
    expect((await lstat(dirname(cwd))).isDirectory()).toBe(true);
    await expect(lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  }
  await mkdir(first);
  const next = await taskDirectory(base, project, "producers");
  expect(next).not.toBe(first);
  expect((await lstat(first)).isDirectory()).toBe(true);
});

it("expands ~/ against the host home directory", async () => {
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", fixture);
  const cwd = await taskDirectory("  ~/agent-work  ", project, "consumers");
  expect(dirname(dirname(dirname(cwd)))).toBe(
    await realpath(join(fixture, "agent-work"))
  );
});

it("uses the same grouping through aliases to the project and external base", async () => {
  const base = join(fixture, "work");
  const baseAlias = join(fixture, "work-alias");
  const projectAlias = join(fixture, "project-alias");
  await mkdir(base);
  await symlink(base, baseAlias, "junction");
  await symlink(project, projectAlias, "junction");
  const direct = await taskDirectory(base, project, "producers");
  const aliased = await taskDirectory(baseAlias, projectAlias, "producers");
  expect(dirname(aliased)).toBe(dirname(direct));
  expect(aliased).not.toBe(direct);
});

it("rejects relative paths and unsafe family names", async () => {
  const base = join(fixture, "work");
  await expect(taskDirectory("work", project, "producers")).rejects.toThrow(
    /绝对路径/
  );
  await expect(taskDirectory(base, project, "../producers")).rejects.toThrow(
    /family/
  );
  await expect(lstat(base)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects the project itself or descendants, including through symlinked prefixes", async () => {
  const alias = join(fixture, "alias");
  await symlink(project, alias, "junction");
  for (const setting of [
    project,
    join(project, "new"),
    alias,
    join(alias, "new", "nested"),
  ]) {
    await expect(taskDirectory(setting, project, "producers")).rejects.toThrow(
      /项目外/
    );
  }
  await expect(lstat(join(project, "new"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("rejects a generated parent symlink into the project before creating anything there", async () => {
  const base = join(fixture, "work");
  await mkdir(base);
  const projectKey = createHash("sha256").update(project).digest("hex");
  await symlink(project, join(base, projectKey), "junction");
  await expect(taskDirectory(base, project, "producers")).rejects.toThrow(
    /项目外/
  );
  await expect(lstat(join(project, "producers"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("does not replace an existing file or a dangling symlink", async () => {
  const file = join(fixture, "file");
  const dangling = join(fixture, "dangling");
  const missing = join(fixture, "missing");
  await writeFile(file, "keep");
  await symlink(missing, dangling, "junction");
  await expect(taskDirectory(file, project, "producers")).rejects.toThrow();
  await expect(
    taskDirectory(join(dangling, "work"), project, "producers")
  ).rejects.toThrow();
  expect((await lstat(file)).isFile()).toBe(true);
  expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
  await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
});
