export const TASK_PATH_START_MARKER = "<!-- RSI-TASK-PATH:START -->";
export const TASK_PATH_END_MARKER = "<!-- RSI-TASK-PATH:END -->";
export const RSI_CLAUDE_SIGNATURE = "# rsi workflow指南";

export function formatTaskPathBlock(taskFilePath?: string | null): string {
  const line = taskFilePath
    ? `当前任务文件位置：\`${taskFilePath}\``
    : "项目演进：由用户在 RSI 面板确认启动。旧版任务文件：未设置。";
  return [TASK_PATH_START_MARKER, line, TASK_PATH_END_MARKER].join("\n");
}

export function renderRsiClaudeMd(taskFilePath?: string | null): string {
  return [
    RSI_CLAUDE_SIGNATURE,
    "",
    formatTaskPathBlock(taskFilePath),
    "",
    "## 元工作流",
    "CLAUDE.md 规定所有 Agent 怎么工作；.rsi/goals.md 是项目演进方向和优先级的唯一来源；.rsi/roles/<角色族>/<名称>.md 只描述专业能力和职责。角色和任务指令不得覆盖红线。",
    "执行前由项目 subagent 用 llm-wiki 的 wiki_list_index、wiki_query 定位卡片，使用 wiki_get_card、wiki_get_concept、wiki_get_skill 沿关系追溯做法、效果、证据和技能。未命中时在授权范围内查阅公开资料。独立且可验证的任务交给 subagent；工具不可用时说明限制，不伪造结果。",
    "核对稳定版本、历史尝试和对应证据，区分观测与假设。记录复现条件、命令、结果及有效和无效动作。触及红线时停止相关操作并记录所需授权。",
    "验证后的可复用经验由项目 subagent 用 wiki_begin_ingest 暂存真实效果和证据文件，读 SCHEMA.md 与 index.md，在隔离目录编写问题、解决方案、效果、证据四段卡片，关联技能、证据和相关卡片，再调用 wiki_commit_ingest；失败修正或 wiki_abort_ingest。",
    "",
    "## 主会话职责",
    "与用户讨论并确认目标（## G001 [P1] 标题，P0 最高至 P3）和专业分工，再维护 .rsi/goals.md 与 .rsi/roles/{producers,schedulers,consumers,verifiers}/*.md。修改目标不回审旧 Issue。由用户在 RSI 面板确认演进分支和集成命令并启动。",
    "普通问答只读 .rsi/issues、.rsi/evidence、.rsi/runtime.json 和 Git，不唤醒执行角色。仅当用户明确选择旧版单任务并确认需求时才调用 rsi_launch_workflow 或 rsi_refresh_task，旧版执行按 task.md。",
    "",
    "## 角色工作约束",
    "演进角色不直接联系其他会话，不修改目标或队列。只有插件可推进稳定分支。",
    "- 生产者：只为取证实验，关联用户目标和可复现差距，不得修改分支。",
    "- 调度者：核实证据、去重，按目标优先级分类，选择消费者和验证者。",
    "- 消费者：先复现，再按方案独立实施和自测，仅在获准的方案分支提交。",
    "- 验证者：对照最新稳定版本独立验证，真实提升且满足约束即可，不要求最终达标。总结未解决部分和尝试证据，供派生新 Issue。",
    "",
    "## 红线",
    "",
    "1. 除删除临时文件类的任何删除行为都必须用户授权。",
    "2. 向互联网发送文件、git push 到 github、gitcode 等对外发送文件操作必须要用户授权。",
    "3. CLAUDE.md 中允许 agent 补充的仅红线行为部分（必须是用户要求补充才可以修改），其他部分严禁修改。",
    "",
  ].join("\n");
}

// Only the shared sections belong in execution sessions, never the main-session controls.
function section(source: string, title: string): string {
  return (
    source
      .split(/(?=^##[ \t]+)/m)
      .find((part) => part.split("\n", 1)[0].trim() === `## ${title}`)
      ?.trim() ?? ""
  );
}

export function evolutionGuide(source: string) {
  const defaults = renderRsiClaudeMd();
  const legacy =
    source.includes(RSI_CLAUDE_SIGNATURE) &&
    (source.includes("worker ↔ verifier") ||
      source.includes("## 旧版单任务") ||
      source.includes("阻塞升级与红线授权"));
  const shared = legacy ? defaults : source;
  const rules = section(source, "红线");
  return {
    workflow: ["元工作流", "角色工作约束"]
      .map((title) => section(shared, title) || section(defaults, title))
      .join("\n\n"),
    rules: rules || section(defaults, "红线"),
  };
}

export function installGuide(previous: string) {
  const fresh = renderRsiClaudeMd();
  const rules = section(previous, "红线");
  if (!rules) return fresh;
  const standard = section(fresh, "红线");
  const preserved = rules.startsWith(standard)
    ? rules
    : standard + "\n" + rules.slice("## 红线".length);
  return fresh.replace(standard, () => preserved);
}

/**
 * Updates only the task.md location block inside an existing RSI CLAUDE.md without touching
 * any user-added Redline items or other sections. If the file isn't an RSI CLAUDE.md yet,
 * returns a fresh template pointing to `taskFilePath`.
 */
export function upsertTaskPathInClaudeMd(
  existingContent: string | null,
  taskFilePath: string
): string {
  const block = formatTaskPathBlock(taskFilePath);
  if (!existingContent || !existingContent.includes(RSI_CLAUDE_SIGNATURE)) {
    return renderRsiClaudeMd(taskFilePath);
  }
  // Migrate the old generated workflow without replacing project-specific redlines.
  if (
    existingContent.includes(
      "阻塞升级与红线授权（worker / verifier -> 主会话）"
    )
  ) {
    const current = renderRsiClaudeMd(taskFilePath);
    const section = /^## 元工作流\r?\n[\s\S]*?(?=^## 红线\r?$)/m;
    existingContent = existingContent.replace(
      section,
      () => current.match(section)![0]
    );
  }
  const markerRegex = new RegExp(
    `${escapeRegExp(TASK_PATH_START_MARKER)}[\\s\\S]*?${escapeRegExp(
      TASK_PATH_END_MARKER
    )}`
  );
  if (markerRegex.test(existingContent)) {
    return existingContent.replace(markerRegex, block);
  }
  return existingContent.replace(
    RSI_CLAUDE_SIGNATURE,
    `${RSI_CLAUDE_SIGNATURE}\n\n${block}`
  );
}

export function extractTaskPathFromClaudeMd(content: string): string | null {
  const markerRegex = new RegExp(
    `${escapeRegExp(
      TASK_PATH_START_MARKER
    )}\\r?\\n([\\s\\S]*?)\\r?\\n${escapeRegExp(TASK_PATH_END_MARKER)}`
  );
  const match = content.match(markerRegex);
  return match ? match[1].trim() : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
