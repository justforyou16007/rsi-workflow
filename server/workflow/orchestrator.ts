import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { RsiSettingsValues } from "../../shared/settings.js";
import type { WorkflowRun } from "../../shared/types.js";
import { ProjectInstaller } from "../project/installer.js";
import { WorkflowStore } from "../state/workflow-store.js";
import { renderRoleTaskMd } from "../templates/task-md.js";
import { atomicWriteFile, expandHomePath } from "../wiki/lock.js";
import { resolveAutoModeId, resolveWorkerAndVerifierProviders } from "./provider-resolver.js";

const ROLE_BOUNDARY = "仅与 task.md 中的对端角色交接，禁止联系主会话。交付、验证、归档和阻塞均须在自己的 .rsi-evidence.md 留证；需要用户确认时暂停。";

export interface LaunchWorkflowInput {
  projectRootPath: string;
  projectDisplayName: string;
  mainWorkspaceId: string;
  mainAgentId: string | null;
  mainProvider: string | null;
  mainModel: string | null;
  taskTitle: string;
  taskDetails: string;
  verificationDetails: string;
  workerProviderOverride?: string;
  verifierProviderOverride?: string;
}

export interface RefreshWorkflowTaskInput {
  runId: string;
  taskTitle: string;
  taskDetails: string;
  verificationDetails: string;
  notifyAgents: boolean;
}

function makeRunSlug(taskTitle: string): string {
  const ascii = taskTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const shortId = randomUUID().slice(0, 6);
  return ascii ? `${ascii}-${shortId}` : `task-${shortId}`;
}

async function assertIsGitRepository(projectRootPath: string): Promise<void> {
  const gitPath = path.join(projectRootPath, ".git");
  try {
    await access(gitPath);
  } catch {
    throw new Error(
      `项目目录 "${projectRootPath}" 不是 Git 仓库（缺少 .git），无法通过 git worktree 隔离 worker 和 verifier 工作目录。请先初始化 git 仓库并至少完成一次提交。`,
    );
  }
}

export class WorkflowOrchestrator {
  constructor(
    private readonly workflowStore: WorkflowStore,
    private readonly projectInstaller: ProjectInstaller,
    private readonly getSettings: () => Promise<RsiSettingsValues>,
  ) {}

  async launchWorkflow(paseo: ServerPaseoApi, input: LaunchWorkflowInput): Promise<WorkflowRun> {
    const projectRootPath = expandHomePath(input.projectRootPath);
    await assertIsGitRepository(projectRootPath);

    const settings = await this.getSettings();
    const { workerProvider, verifierProvider } = await resolveWorkerAndVerifierProviders(
      paseo,
      settings,
      {
        mainProvider: input.mainProvider,
        mainModel: input.mainModel,
        workerProviderOverride: input.workerProviderOverride,
        verifierProviderOverride: input.verifierProviderOverride,
      },
    );

    const runSlug = makeRunSlug(input.taskTitle);
    const runId = `rsi-${runSlug}`;
    const workerBranch = `rsi/${runSlug}-worker`;
    const verifierBranch = `rsi/${runSlug}-verifier`;

    // 1. Create two isolated git worktree workspaces for worker and verifier.
    const workerWorkspace = await paseo.workspaces.create({
      title: `worker · ${input.taskTitle.trim()}`,
      source: {
        kind: "worktree",
        cwd: projectRootPath,
        action: "branch-off",
        branchName: workerBranch,
        worktreeSlug: `${runId}-worker`,
      },
    });

    const verifierWorkspace = await paseo.workspaces.create({
      title: `verifier · ${input.taskTitle.trim()}`,
      source: {
        kind: "worktree",
        cwd: projectRootPath,
        action: "branch-off",
        branchName: verifierBranch,
        worktreeSlug: `${runId}-verifier`,
      },
    });

    const workerWorktreePath = workerWorkspace.directory;
    const verifierWorktreePath = verifierWorkspace.directory;
    if (!workerWorktreePath || !verifierWorktreePath) {
      throw new Error("Paseo 未返回新创建的 worktree 目录路径，无法写入 task.md。");
    }

    // 2. Resolve auto mode for worker & verifier so neither stalls waiting on interactive prompts,
    //    then create the named `worker` and `verifier` sessions without initial prompt first
    //    so both agent IDs exist before writing peer-aware task.md files.
    const [workerModeId, verifierModeId] = await Promise.all([
      resolveAutoModeId(paseo, workerProvider, workerWorktreePath),
      resolveAutoModeId(paseo, verifierProvider, verifierWorktreePath),
    ]);

    const workerAgent = await workerWorkspace.agents.create({
      title: "worker",
      config: {
        provider: workerProvider,
        systemPrompt: ROLE_BOUNDARY,
        ...(workerModeId ? { modeId: workerModeId } : {}),
      },
      labels: {
        rsiRole: "worker",
        rsiRunId: runId,
      },
    });

    const verifierAgent = await verifierWorkspace.agents.create({
      title: "verifier",
      config: {
        provider: verifierProvider,
        systemPrompt: ROLE_BOUNDARY,
        ...(verifierModeId ? { modeId: verifierModeId } : {}),
      },
      labels: {
        rsiRole: "verifier",
        rsiRunId: runId,
      },
    });

    const now = new Date().toISOString();
    const run: WorkflowRun = {
      runId,
      projectRootPath,
      projectDisplayName: input.projectDisplayName,
      mainWorkspaceId: input.mainWorkspaceId,
      mainAgentId: input.mainAgentId,
      workerWorkspaceId: workerWorkspace.id,
      workerAgentId: workerAgent.id,
      workerWorktreePath,
      workerBranch,
      verifierWorkspaceId: verifierWorkspace.id,
      verifierAgentId: verifierAgent.id,
      verifierWorktreePath,
      verifierBranch,
      taskTitle: input.taskTitle.trim(),
      taskDetails: input.taskDetails.trim(),
      verificationDetails: input.verificationDetails.trim(),
      taskRevision: 1,
      status: "running",
      workerProvider,
      verifierProvider,
      createdAt: now,
      updatedAt: now,
    };

    // 3. Write role-specific task.md into both worktrees and update task.md path in both CLAUDE.md files.
    await this.writeRoleFiles(run);

    // 4. Persist workflow run before kicking off initial turns.
    await this.workflowStore.saveRun(run);

    // 5. Kick off verifier (standby + pre-read) and worker (execute task).
    await Promise.all([
      paseo.agents
        .ref(verifierAgent.id)
        .send(
          [
            `你是本项目的 **verifier**（Run ID: \`${run.runId}\`, Revision \`v${run.taskRevision}\`）。`,
            `请先阅读本工作目录的 \`CLAUDE.md\` 与 \`task.md\`（路径：\`${path.join(verifierWorktreePath, "task.md")}\`），并先 dispatch subagent 检索共享 \`llm-wiki\` 了解历史验收经验。`,
            `随后待命等待 **worker**（\`${workerAgent.id}\`）发送交付通知后再独立开展验证；验证完成后先归档知识卡片到 \`llm-wiki\`，再直接通知 worker 检验结果与归档摘要。`,
          ].join("\n"),
        ),
      paseo.agents
        .ref(workerAgent.id)
        .send(
          [
            `你是本项目的 **worker**（Run ID: \`${run.runId}\`, Revision \`v${run.taskRevision}\`）。`,
            `请先阅读本工作目录的 \`CLAUDE.md\` 与 \`task.md\`（路径：\`${path.join(workerWorktreePath, "task.md")}\`）。`,
            `动手前必须先按约束 dispatch subagent 检索共享 \`llm-wiki\`（未命中再检索互联网知识，仍缺失则记录阻塞并暂停）。`,
            `完成交付并本地 \`git commit\` 后，直接调用 \`send_agent_prompt\` 通知 **verifier**（\`${verifierAgent.id}\`）。`,
          ].join("\n"),
        ),
    ]);

    return run;
  }

  /**
   * Synchronously refreshes `task.md` in BOTH worker and verifier worktrees when
   * the main session updates requirements or verification details.
   */
  async refreshTask(
    paseo: ServerPaseoApi,
    input: RefreshWorkflowTaskInput,
  ): Promise<{
    run: WorkflowRun;
    notifiedWorker: boolean;
    notifiedVerifier: boolean;
    warnings: string[];
  }> {
    const existing = await this.workflowStore.getRun(input.runId);
    if (!existing) {
      throw new Error(`未找到工作流记录：${input.runId}`);
    }

    const updated: WorkflowRun = {
      ...existing,
      taskTitle: input.taskTitle.trim(),
      taskDetails: input.taskDetails.trim(),
      verificationDetails: input.verificationDetails.trim(),
      taskRevision: existing.taskRevision + 1,
      updatedAt: new Date().toISOString(),
    };

    await this.writeRoleFiles(updated);
    await this.workflowStore.saveRun(updated);

    let notifiedWorker = false;
    let notifiedVerifier = false;
    const warnings: string[] = [];

    if (input.notifyAgents) {
      const workerMsg = `${ROLE_BOUNDARY} 插件已刷新任务至 Revision \`v${updated.taskRevision}\`（标题：${updated.taskTitle}）。请立即重新阅读本目录的 \`task.md\`，按最新任务详情和验证标准继续执行。`;
      const verifierMsg = `${ROLE_BOUNDARY} 插件已刷新任务至 Revision \`v${updated.taskRevision}\`（标题：${updated.taskTitle}）。请立即重新阅读本目录的 \`task.md\`，按最新验证标准核验后续交付。`;

      try {
        await paseo.agents.ref(updated.workerAgentId).send(workerMsg);
        notifiedWorker = true;
      } catch (error) {
        warnings.push(
          `通知 worker 失败（task.md 已成功更新）：${error instanceof Error ? error.message : String(error)}`,
        );
      }

      try {
        await paseo.agents.ref(updated.verifierAgentId).send(verifierMsg);
        notifiedVerifier = true;
      } catch (error) {
        warnings.push(
          `通知 verifier 失败（task.md 已成功更新）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      run: updated,
      notifiedWorker,
      notifiedVerifier,
      warnings,
    };
  }

  async writeRoleFiles(run: WorkflowRun): Promise<void> {
    const workerTaskPath = path.join(run.workerWorktreePath, "task.md");
    const verifierTaskPath = path.join(run.verifierWorktreePath, "task.md");

    await Promise.all([
      atomicWriteFile(workerTaskPath, renderRoleTaskMd(run, "worker")),
      atomicWriteFile(verifierTaskPath, renderRoleTaskMd(run, "verifier")),
      this.projectInstaller.updateWorktreeClaudeTaskPath(
        run.workerWorktreePath,
        workerTaskPath,
        run.projectRootPath,
      ),
      this.projectInstaller.updateWorktreeClaudeTaskPath(
        run.verifierWorktreePath,
        verifierTaskPath,
        run.projectRootPath,
      ),
    ]);
  }
}
