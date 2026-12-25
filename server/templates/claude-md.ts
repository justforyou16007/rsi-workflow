const parallelRule =
  "所有可以并行的部分都必须并行，严禁将无依赖的任务串行处理。先识别真实的输入依赖、共享写入冲突和授权边界；独立检索、取证、方案实验和验证应同时派发，不逐个等待。仅依赖前序结果或必须互斥的操作按顺序执行，遵守并发上限，名额不足时排队，不得绕过限制。";
export const RSI_CLAUDE_SIGNATURE = "# rsi workflow指南";

export function renderRsiClaudeMd(): string {
  return [
    RSI_CLAUDE_SIGNATURE,
    "",
    "## 元工作流",
    parallelRule,
    "CLAUDE.md 规定所有 Agent 怎么工作；.rsi/goals.md 是项目演进方向和优先级的唯一来源；.rsi/roles/<角色族>/<名称>.md 只描述专业能力和职责。角色和任务指令不得覆盖红线。",
    "执行前由项目 subagent 用 llm-wiki 的 wiki_list_index、wiki_query 定位卡片，使用 wiki_get_card、wiki_get_concept、wiki_get_skill 沿关系追溯做法、效果、证据和技能。未命中时在授权范围内查阅公开资料。独立且可验证的任务交给 subagent；工具不可用时说明限制，不伪造结果。",
    "核对稳定版本、历史尝试和对应证据，区分观测与假设。记录复现条件、命令、结果及有效和无效动作。触及红线时停止相关操作并记录所需授权。",
    "验证后的可复用经验由项目 subagent 用 wiki_begin_ingest 暂存真实效果和证据文件，读 SCHEMA.md 与 index.md，在隔离目录编写问题、解决方案、效果、证据四段卡片，关联技能、证据和相关卡片，再调用 wiki_commit_ingest；失败修正或 wiki_abort_ingest。",
    "",
    "## 主会话职责",
    "配置演进时，先读取项目根目录 .rsi/evolution.json、.rsi/goals.md 和角色文件（如有），检查 Git 分支、worktree、依赖锁文件、测试脚本及 CI。主动给出可在全新 worktree 执行的完整集成命令（含必要依赖准备）、未检出的本地演进分支、目标优先级和验收方法。只询问无法从仓库确定的事项，不让用户填表。",
    "在聊天中列出具体分支、起点、完整命令、目标与约束，先取得用户确认。若缺少分支，明确征得同意后用 git branch <分支> <已确认的提交> 创建，不切换、不重置、不推送。确认前不得写入或执行命令测试。",
    '确认后在项目根目录自动创建 .rsi/，将目标和约束写入 .rsi/goals.md（每项目标用 ## G001 [P1] 标题，编号唯一，P0 最高至 P3），将配置写入 .rsi/evolution.json，严格格式为 {"branch":"已确认分支","testCommand":"已确认命令"}。不得写入凭据。只改目标时不要改分支和命令，不重审旧 Issue。按确认的分工维护 .rsi/roles/{producers,schedulers,consumers,verifiers}/*.md。',
    "写后回读核对，告知用户在 RSI 面板直接确认启动，无需重新填写。运行期间不要更换分支或命令。普通问答只读 .rsi/issues、.rsi/evidence、.rsi/runtime.json 和 Git，不联系执行角色。",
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
  const workflow = ["元工作流", "角色工作约束"]
    .map((title) => section(shared, title) || section(defaults, title))
    .join("\n\n");
  return {
    workflow: workflow.includes(parallelRule)
      ? workflow
      : `${parallelRule}\n\n${workflow}`,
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
