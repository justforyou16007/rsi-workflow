import { access, copyFile, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProjectInstallStatus } from "../../shared/types.js";
import {
  extractTaskPathFromClaudeMd,
  installGuide,
  RSI_CLAUDE_SIGNATURE,
  upsertTaskPathInClaudeMd,
} from "../templates/claude-md.js";
import { atomicWriteFile, atomicWriteJson, expandHomePath, withAtomicLock } from "../wiki/lock.js";

interface InstalledProjectsRegistry {
  projects: Record<
    string,
    {
      projectRootPath: string;
      installedAt: string;
      backupPath: string | null;
    }
  >;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export class ProjectInstaller {
  private readonly stateDir: string;
  private readonly registryPath: string;

  constructor(stateDir = path.join(os.homedir(), ".rsi-workflow")) {
    this.stateDir = stateDir;
    this.registryPath = path.join(stateDir, "installed-projects.json");
  }

  private async readRegistryUnlocked(): Promise<InstalledProjectsRegistry> {
    try {
      const raw = await readFile(this.registryPath, "utf8");
      const parsed = JSON.parse(raw) as InstalledProjectsRegistry;
      return { projects: parsed.projects ?? {} };
    } catch {
      return { projects: {} };
    }
  }

  async inspectProject(rawPath: string): Promise<ProjectInstallStatus> {
    const projectRootPath = expandHomePath(rawPath);
    const claudePath = path.join(projectRootPath, "CLAUDE.md");
    const defaultBackup = path.join(projectRootPath, "CLAUDE.md.bak");
    const hasClaudeMd = await exists(claudePath);
    const hasDefaultBackup = await exists(defaultBackup);

    let installed = false;
    let taskPathLine: string | null = null;
    if (hasClaudeMd) {
      const content = await readFile(claudePath, "utf8");
      installed = content.includes(RSI_CLAUDE_SIGNATURE);
      taskPathLine = extractTaskPathFromClaudeMd(content);
    }

    const reg = await this.readRegistryUnlocked();
    const record = reg.projects[projectRootPath];
    const backupPath = record?.backupPath ?? (hasDefaultBackup ? defaultBackup : null);

    return {
      projectRootPath,
      installed,
      hasClaudeMd,
      hasBackup: Boolean(backupPath && (await exists(backupPath))),
      backupPath: backupPath && (await exists(backupPath)) ? backupPath : null,
      taskPathLine,
    };
  }

  async listInstalledProjects(): Promise<ProjectInstallStatus[]> {
    const reg = await this.readRegistryUnlocked();
    const paths = Object.keys(reg.projects).sort();
    const results: ProjectInstallStatus[] = [];
    for (const projectPath of paths) {
      if (await exists(projectPath)) {
        results.push(await this.inspectProject(projectPath));
      }
    }
    return results;
  }

  /**
   * Installs RSI Workflow CLAUDE.md into the target project directory.
   * Per user choice: if an existing CLAUDE.md is present, back it up first (to CLAUDE.md.bak,
   * or timestamped CLAUDE.md.bak.<ts> if CLAUDE.md.bak already exists) then overwrite.
   */
  async installToProject(rawPath: string): Promise<{
    status: ProjectInstallStatus;
    message: string;
  }> {
    const projectRootPath = expandHomePath(rawPath);
    let info;
    try {
      info = await stat(projectRootPath);
    } catch {
      throw new Error(`目标项目目录不存在：${projectRootPath}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`目标路径不是目录：${projectRootPath}`);
    }

    return withAtomicLock(this.stateDir, async () => {
      const claudePath = path.join(projectRootPath, "CLAUDE.md");
      let backupPath: string | null = null;

      if (await exists(claudePath)) {
        const primaryBackup = path.join(projectRootPath, "CLAUDE.md.bak");
        if (!(await exists(primaryBackup))) {
          backupPath = primaryBackup;
        } else {
          const ts = new Date().toISOString().replace(/[:.]/g, "-");
          backupPath = path.join(projectRootPath, `CLAUDE.md.bak.${ts}`);
        }
        await copyFile(claudePath, backupPath);
      }

      const content = installGuide(backupPath ? await readFile(backupPath, "utf8") : "");
      await atomicWriteFile(claudePath, content);

      const reg = await this.readRegistryUnlocked();
      reg.projects[projectRootPath] = {
        projectRootPath,
        installedAt: new Date().toISOString(),
        backupPath: backupPath ?? reg.projects[projectRootPath]?.backupPath ?? null,
      };
      await atomicWriteJson(this.registryPath, reg);

      const status = await this.inspectProject(projectRootPath);
      const message = backupPath
        ? `已备份原 CLAUDE.md 至 ${path.basename(backupPath)} 并覆盖写入 RSI Workflow 指南。`
        : "已写入 RSI Workflow CLAUDE.md 至项目根目录。";

      return { status, message };
    });
  }

  /**
   * Updates the `task.md` location block in a role worktree's CLAUDE.md.
   * If the main project root already has an installed RSI CLAUDE.md (even if not yet
   * committed to git when the worktree branched off), carries that content over first
   * so user-added Redline items are preserved inside the worktree too.
   */
  async updateWorktreeClaudeTaskPath(
    worktreeDir: string,
    taskFilePath: string,
    projectRootPath?: string,
  ): Promise<void> {
    const claudePath = path.join(worktreeDir, "CLAUDE.md");
    let existing: string | null = null;
    if (await exists(claudePath)) {
      existing = await readFile(claudePath, "utf8");
    }
    if ((!existing || !existing.includes(RSI_CLAUDE_SIGNATURE)) && projectRootPath) {
      const rootClaudePath = path.join(projectRootPath, "CLAUDE.md");
      if (await exists(rootClaudePath)) {
        const rootContent = await readFile(rootClaudePath, "utf8");
        if (rootContent.includes(RSI_CLAUDE_SIGNATURE)) {
          existing = rootContent;
        }
      }
    }
    const updated = upsertTaskPathInClaudeMd(existing, taskFilePath);
    await atomicWriteFile(claudePath, updated);
  }
}
