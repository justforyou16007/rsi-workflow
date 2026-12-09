export const TASK_PATH_START_MARKER = "<!-- RSI-TASK-PATH:START -->";
export const TASK_PATH_END_MARKER = "<!-- RSI-TASK-PATH:END -->";
export const RSI_CLAUDE_SIGNATURE = "# rsi workflow指南";

export function formatTaskPathBlock(taskFilePath?: string | null): string {
  const line = taskFilePath
    ? `当前任务文件位置：\`${taskFilePath}\``
    : "当前任务文件位置：尚未初始化（在主会话与用户确认任务和验证目标后，由主会话调用 `rsi_launch_workflow` 自动创建 worker / verifier 工作区并写入对应 `task.md`）";
  return [TASK_PATH_START_MARKER, line, TASK_PATH_END_MARKER].join("\n");
}

export function renderRsiClaudeMd(taskFilePath?: string | null): string {
  return [
    RSI_CLAUDE_SIGNATURE,
    "",
    formatTaskPathBlock(taskFilePath),
    "",
    "## 元工作流",
    "",
    "本仓库采用基于 Paseo 的三角色协作工作流：`主会话（与人交流） <--- worker（交付任务产出） ---> verifier（验证任务产出）`。`worker` 与 `verifier` 运行在各自独立的 git worktree 工作区中，会话名分别为 `worker` 与 `verifier`。",
    "",
    "1. **需求确认与自动下发（主会话 <-> 人类）**",
    "   - **主会话**负责在对话中与用户充分讨论、澄清并反复修正两项内容：**精确的任务详情**（目标、范围、约束、交付物）与**精确的验证目标**（验证步骤、数据/命令、通过门槛、必须产出的本机效果与证据文件）。",
    "   - **严禁未经用户明确确认就启动任务**。当用户在对话中明确确认任务详情与验证目标后，**主会话直接调用内置的 `rsi-workflow` MCP 工具 `rsi_launch_workflow`**（自动传入完整的 `taskTitle`、`taskDetails`、`verificationDetails`），由插件在 Paseo 中自动完成：",
    "     1. 为 `worker` 与 `verifier` 分别创建独立的 git worktree 工作区及命名会话；",
    "     2. 将各自角色信息、三方真实会话 ID、任务详情和验证目标写入各自工作目录的 `task.md`；",
    "     3. 更新两个 worktree 下 `CLAUDE.md` 顶部的 `task.md` 路径并启动双方执行。",
    "   - 后续若用户在主会话中补充或修正了任务详情或验证标准，确认后**主会话直接调用 `rsi_refresh_task`**，插件会自动同步刷新 `worker` 与 `verifier` 两侧的 `task.md`（版本号递增）并通知双方先重读最新 `task.md` 再继续执行。主会话也可随时调用 `rsi_get_workflow_status` 查看当前工作流状态。",
    "   - （主会话本身专注与人对齐需求、协调进度与做红线授权决策，不直接替代 `worker` 写代码交付或替代 `verifier` 做独立验收。）",
    "",
    "2. **执行与交付通知（worker -> verifier）**",
    "   - `worker` 严格以本工作目录 `task.md` 为唯一任务定义；动手前必须先按「角色工作约束 1」检索共享 `llm-wiki` 与互联网知识，独立子任务必须按「角色工作约束 2」交由 subagent 执行。",
    "   - 完成实现与本地自检后，在 `worker` worktree 内提交本地 `git commit`（严禁未经授权 `git push`），然后直接调用 Paseo 提供的 `send_agent_prompt` 工具通知 `task.md` 中记录的 `verifier` 会话 ID。",
    "   - 交付通知必须写明：当前 `task.md` 版本号（revision）、交付分支与 commit hash、`worker` worktree 路径、改动摘要，以及可供核验的本机产物/日志文件路径。",
    "",
    "3. **独立验证与知识归档联动（verifier -> worker / 主会话）**",
    "   - `verifier` 收到 `worker` 通知后，在自己的独立 worktree 中检出或读取 `worker` 交付的 commit/产物，严格按照 `task.md` 中的验证标准独立验证（不得盲信 `worker` 自述）。",
    "   - 每次验证完成后，`verifier` 必须先调用 `llm-wiki` MCP 的 `wiki_ingest` 将本次验证沉淀的经验（附带本机真实存在的效果文件 `effectFiles` 与证据文件 `evidenceFiles`）交给 Wiki 写入 Agent 编译归档：Wiki Agent 会自动总结为「问题 / 解决方案 / 效果 / 证据」四段式卡片、引用或新建 `wiki/skills` 文档、建立与已有卡片的关联关系并更新跨项目概念页，最后经规则校验原子提交。",
    "   - 归档完成后，`verifier` 直接调用 `send_agent_prompt` 通知 `task.md` 中记录的 `worker` 会话 ID，内容包含：",
    "     1. 明确结论（`PASS` 或 `FAIL`）、不通过时的具体缺陷列表及验证证据文件路径；",
    "     2. 本次已归档的 `llm-wiki` 卡片 ID、关联 skill 与归档摘要，并要求 `worker` 调用 `wiki_ingest` 补充归档 worker 侧知识（实现方案、排查经验、复用 skill 等）。",
    "   - 若结论为 `FAIL`：`worker` 归档 worker 侧知识并修复问题后重新本地 commit，再次直接通知 `verifier` 验证；若结论为 `PASS`：`verifier` 同时调用 `send_agent_prompt` 通知 `task.md` 中记录的 `主会话` ID，由主会话向用户汇报最终交付成果。",
    "",
    "4. **阻塞升级与红线授权（worker / verifier -> 主会话）**",
    "   - 当检索共享 `llm-wiki` 与互联网知识（GitHub Issue、Google Search 等）后仍缺乏执行所需关键信息时，严禁猜测动手，必须调用 `send_agent_prompt` 通知 `主会话` 向用户询问。",
    "   - 任何触碰下方「红线」的操作，必须先通知 `主会话` 取得用户明确授权后方可执行。",
    "",
    "## 角色工作约束",
    "",
    "1. 在每次执行任务前要 dispatch subagent 检索 llm wiki，如果没有发现相应知识则搜索 github issue、google search 等互联网知识，获取到任务所需知识后再动手，否则通过主会话询问用户。",
    "2. 在每次执行任务时，如果任务为独立任务（输入输出可验证，如监控、提交作业等），则必须交给 subagent 执行，不要在角色会话中直接执行。",
    "3. verifier 在每次验证完成后需要把知识按照上述 llm wiki 要求归档到 llm wiki 卡片中，完成后将归档信息总结并通知 worker 归档 worker 侧知识。",
    "",
    "## 红线",
    "",
    "1. 除删除临时文件类的任何删除行为都必须用户授权。",
    "2. 向互联网发送文件、git push 到 github、gitcode 等对外发送文件操作必须要用户授权。",
    "3. CLAUDE.md 中允许 agent 补充的仅红线行为部分（必须是用户要求补充才可以修改），其他部分严禁修改。",
    "",
  ].join("\n");
}

/**
 * Updates only the task.md location block inside an existing RSI CLAUDE.md without touching
 * any user-added Redline items or other sections. If the file isn't an RSI CLAUDE.md yet,
 * returns a fresh template pointing to `taskFilePath`.
 */
export function upsertTaskPathInClaudeMd(
  existingContent: string | null,
  taskFilePath: string,
): string {
  const block = formatTaskPathBlock(taskFilePath);
  if (!existingContent || !existingContent.includes(RSI_CLAUDE_SIGNATURE)) {
    return renderRsiClaudeMd(taskFilePath);
  }
  const markerRegex = new RegExp(
    `${escapeRegExp(TASK_PATH_START_MARKER)}[\\s\\S]*?${escapeRegExp(TASK_PATH_END_MARKER)}`,
  );
  if (markerRegex.test(existingContent)) {
    return existingContent.replace(markerRegex, block);
  }
  return existingContent.replace(
    RSI_CLAUDE_SIGNATURE,
    `${RSI_CLAUDE_SIGNATURE}\n\n${block}`,
  );
}

export function extractTaskPathFromClaudeMd(content: string): string | null {
  const markerRegex = new RegExp(
    `${escapeRegExp(TASK_PATH_START_MARKER)}\\r?\\n([\\s\\S]*?)\\r?\\n${escapeRegExp(TASK_PATH_END_MARKER)}`,
  );
  const match = content.match(markerRegex);
  return match ? match[1].trim() : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
