import type { WorkflowRun } from "../../shared/types.js";

export function renderRoleTaskMd(
  run: WorkflowRun,
  role: "worker" | "verifier",
): string {
  const isWorker = role === "worker";
  const selfWorkspaceId = isWorker ? run.workerWorkspaceId : run.verifierWorkspaceId;
  const selfAgentId = isWorker ? run.workerAgentId : run.verifierAgentId;
  const selfWorktree = isWorker ? run.workerWorktreePath : run.verifierWorktreePath;
  const selfBranch = isWorker ? run.workerBranch : run.verifierBranch;

  const peerRole = isWorker ? "verifier" : "worker";
  const peerAgentId = isWorker ? run.verifierAgentId : run.workerAgentId;
  const peerWorkspaceId = isWorker ? run.verifierWorkspaceId : run.workerWorkspaceId;
  const peerWorktree = isWorker ? run.verifierWorktreePath : run.workerWorktreePath;
  const peerBranch = isWorker ? run.verifierBranch : run.workerBranch;

  const roleInstructions = isWorker
    ? [
        "### Worker 执行清单",
        "",
        "1. 每次动手前先 dispatch subagent 检索共享 `llm-wiki`：先调 `wiki_list_index` 浏览总目录（可配合 `wiki_query` 过滤），再调 `wiki_get_card` / `wiki_get_concept` / `wiki_get_skill` 顺着卡片的 `relations` 与 `incomingRelations` 追溯历史做法、效果、证据与对应 skill；未命中则检索 GitHub Issue / Google 等互联网知识；仍不足以行动时，通过 `send_agent_prompt` 通知主会话向用户确认。",
        "2. 独立、输入输出可验证的子任务（如跑长测、提交作业、监控日志等）必须交由 subagent 执行。",
        "3. 完成任务产出并自检后，先在当前 worktree 提交本地 `git commit`（严禁未经授权 `git push`）。",
        `4. 使用 \`send_agent_prompt\` 直接通知 **verifier**（\`agentId: ${peerAgentId}\`），消息中必须附带：任务版本号 \`v${run.taskRevision}\`、分支 \`${selfBranch}\` 与 commit hash、worktree 路径 \`${selfWorktree}\`、变更摘要及本机测试/产物文件路径。`,
        "5. 收到 `verifier` 发回的检验结果与归档摘要后：dispatch subagent 调用 `wiki_begin_ingest` -> 在隔离目录编译四段式卡片/新建或引用 skill/建立卡片关系与概念页 -> 调用 `wiki_commit_ingest` 原子归档 worker 侧知识；若结论为 `FAIL` 则修复缺陷后再次提交并通知 `verifier`。",
      ]
    : [
        "### Verifier 验证清单",
        "",
        "1. 每次验证前先 dispatch subagent 检索共享 `llm-wiki`（`wiki_list_index` -> `wiki_get_card`/`wiki_get_concept`/`wiki_get_skill` 顺关系链追溯历史验收经验、常见坑与关联 skills）；未命中则查阅互联网知识；缺少关键验收信息时，通过 `send_agent_prompt` 通知主会话向用户确认。",
        "2. 独立、输入输出可验证的验证子任务（如运行测试集、监控基准脚本等）必须交由 subagent 执行。",
        `3. 收到 **worker**（\`agentId: ${peerAgentId}\`）交付通知后，在当前隔离 worktree 中读取或检出 worker 的交付分支/commit（如 \`git fetch "${peerWorktree}" "${peerBranch}"\` 后在本地分支核验），严格按下方「如何验证的详情」独立验证，不得盲信自述。`,
        "4. 验证完成后，**先** dispatch subagent 调用 `wiki_begin_ingest`（传入本机效果/证据文件）-> 在隔离目录中编译四段式卡片、引用或创建 `wiki/skills`、建立卡片关系并更新概念页 -> 调用 `wiki_commit_ingest` 通过规则闸门原子归档。",
        `5. 归档完成后，直接调用 \`send_agent_prompt\` 通知 **worker**（\`agentId: ${peerAgentId}\`），明确给出 \`PASS\` / \`FAIL\` 结论、缺陷清单与本机证据路径，并附上本次归档的 wiki 卡片 ID 与摘要，提醒 worker 归档 worker 侧知识。`,
        run.mainAgentId
          ? `6. 若最终结论为 \`PASS\`，同步调用 \`send_agent_prompt\` 通知 **主会话**（\`agentId: ${run.mainAgentId}\`）汇报验收通过与最终 commit。`
          : "6. 若最终结论为 `PASS`，在总结中清晰列出验收通过结论与最终 commit 供主会话查阅。",
      ];

  return [
    `# RSI Workflow Task — ${role.toUpperCase()}`,
    "",
    `- **Run ID**: \`${run.runId}\``,
    `- **任务修订版本 (Revision)**: \`v${run.taskRevision}\``,
    `- **当前角色**: \`${role}\``,
    `- **所属项目**: \`${run.projectDisplayName}\` (\`${run.projectRootPath}\`)`,
    `- **更新时间**: ${run.updatedAt}`,
    "",
    "## 协作会话信息（用于 `send_agent_prompt` 直接通知）",
    "",
    "| 角色 | Agent ID | Workspace ID | Worktree 路径 | Git 分支 |",
    "| --- | --- | --- | --- | --- |",
    `| 主会话 (main) | \`${run.mainAgentId ?? "未绑定"}\` | \`${run.mainWorkspaceId}\` | \`${run.projectRootPath}\` | - |`,
    `| 当前角色 (${role}) | \`${selfAgentId}\` | \`${selfWorkspaceId}\` | \`${selfWorktree}\` | \`${selfBranch}\` |`,
    `| 对端角色 (${peerRole}) | \`${peerAgentId}\` | \`${peerWorkspaceId}\` | \`${peerWorktree}\` | \`${peerBranch}\` |`,
    "",
    "## 角色职责",
    "",
    ...roleInstructions,
    "",
    `## 任务标题`,
    "",
    run.taskTitle.trim(),
    "",
    "## 任务详情",
    "",
    run.taskDetails.trim(),
    "",
    "## 如何验证的详情",
    "",
    run.verificationDetails.trim(),
    "",
  ].join("\n");
}
