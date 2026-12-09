import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectInstaller } from "../server/project/installer.js";
import {
  extractTaskPathFromClaudeMd,
  RSI_CLAUDE_SIGNATURE,
} from "../server/templates/claude-md.js";

describe("ProjectInstaller CLAUDE.md backup & overwrite and task.md path updates", () => {
  let tmpDir: string;
  let stateDir: string;
  let projectDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-installer-"));
    stateDir = path.join(tmpDir, "state");
    projectDir = path.join(tmpDir, "my-project");
    await mkdtemp(path.join(tmpDir, "dummy-"));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("backs up existing CLAUDE.md to CLAUDE.md.bak before overwriting with RSI template", async () => {
    const original = "# Old Project Rules\nDo not delete me.\n";
    await writeFile(path.join(projectDir, "CLAUDE.md"), original, "utf8");

    const installer = new ProjectInstaller(stateDir);
    const res = await installer.installToProject(projectDir);

    expect(res.status.installed).toBe(true);
    expect(res.status.hasBackup).toBe(true);
    expect(res.status.backupPath).toBe(path.join(projectDir, "CLAUDE.md.bak"));

    const backupContent = await readFile(path.join(projectDir, "CLAUDE.md.bak"), "utf8");
    expect(backupContent).toBe(original);

    const installedContent = await readFile(path.join(projectDir, "CLAUDE.md"), "utf8");
    expect(installedContent).toContain(RSI_CLAUDE_SIGNATURE);
    expect(installedContent).toContain("## 元工作流");
    expect(installedContent).toContain("## 角色工作约束");
    expect(installedContent).toContain("## 红线");
    expect(installedContent).toContain("除删除临时文件类的任何删除行为都必须用户授权");
    expect(installedContent).toContain("CLAUDE.md 中允许 agent 补充的仅红线行为部分");
  });

  it("updates only task.md path in worktree CLAUDE.md while preserving user-added Redline items", async () => {
    const installer = new ProjectInstaller(stateDir);
    await installer.installToProject(projectDir);

    // Simulate user asking agent to append a custom Redline rule #4.
    const claudePath = path.join(projectDir, "CLAUDE.md");
    const current = await readFile(claudePath, "utf8");
    await writeFile(
      claudePath,
      `${current}4. 严禁修改生产数据库配置文件。\n`,
      "utf8",
    );

    const taskFile = path.join(projectDir, "task.md");
    await installer.updateWorktreeClaudeTaskPath(projectDir, taskFile);

    const updated = await readFile(claudePath, "utf8");
    expect(extractTaskPathFromClaudeMd(updated)).toContain(taskFile);
    expect(updated).toContain("4. 严禁修改生产数据库配置文件。");
  });
});
