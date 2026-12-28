const parallelRule =
  "所有可以并行的部分都必须并行，严禁将无依赖的任务串行处理。先识别真实的输入依赖、共享写入冲突和授权边界；独立检索、建图、评审和无依赖节点应并行处理，不逐个等待。仅依赖前序结果或必须互斥的操作按顺序执行，遵守并发上限，名额不足时排队，不得绕过限制。";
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
    "配置演进时，先读取项目根目录 .rsi/evolution.json、.rsi/goals.md 和角色文件（如有），只读检查 Git 分支、worktree、依赖锁文件、测试脚本及 CI。主动提出可在全新 worktree 使用的完整验证命令（含必要的依赖准备）、未检出的本地稳定分支、目标优先级和验收方法。只询问无法从仓库确定的事项，不让用户填表。",
    "在聊天中列出分支、起点、完整命令、每轮受控验证次数、可选补查、目标与约束，先取得用户确认。若缺少分支，明确征得同意后用 git branch <分支> <已确认的提交> 创建，不切换、不重置、不推送。主会话也不运行受控实验或验证命令。",
    '确认后在项目根目录自动创建 .rsi/，将目标和约束写入 .rsi/goals.md（每项目标用 ## G001 [P1] 标题，编号唯一，P0 最高至 P3）。将配置写入 .rsi/evolution.json，例如 {"branch":"已确认分支","testCommand":"已确认的完整验证命令","validationRunsPerRound":1,"solverCount":8,"verifierCount":4}。不得写入凭据。',
    "validationRunsPerRound 为正整数，默认 1，必须先预留首个候选的完整验证。可选 supplementCommand 必须是另行授权且不同于 testCommand 的针对性检查，不是重跑完整验证；没有该配置或没有余量时不得补查。每次插件启动的受控作业计一次，即使失败也不返还；不得用循环、恢复或重试绕过次数。",
    "solverCount 默认 8，verifierCount 默认 4，分别可配为 1–32 的整数；全局同时运行最多 32 个插件会话，这不是验证次数或宿主内部 Subagent 上限。角色模板放在 .rsi/roles/{solver,verifier}/*.md。角色需求通过独立人工审批卡处理。旧任务文件仅作历史资料，不读取为调度输入、不写入、不删除。",
    "写后回读核对，告知用户在 RSI 面板核对并启动，无需重新填写。运行期间不得改变验收条件；关键条件变更须暂停并重新确认。普通问答只读 .rsi/rounds、.rsi/evidence 和 Git，不联系执行会话。",
    "",
    "## 角色工作约束",
    "Solver 与 Verifier 从同一固定基线独立建图，各自并行评审、由新的编辑会话整理；每次任务使用新会话，同一角色模板可重复实例化。独立提案前不读他人的同轮草稿；跨组织只交换候选、约束、事实和证据等必要产物。保留可选路线和来源，按依赖执行，失败结果也入档。",
    "Agent 和所有 Subagent 不得运行或委托运行任何受控实验、验证或其等效命令（含 testCommand 和 supplementCommand）。只有插件在干净隔离环境对完整 Solver 候选执行一次完整验证并记录原始证据。要硬性防绕过，受控环境必须只授予插件执行权限。",
    "- Solver：按用户目标提出端到端路线并交付完整候选、复现说明和收益主张。只有明确授权的 Solver execute 可在指定工作分支提交；其余会话和 Subagent 不得提交或写 Git 引用。不得修改验收条件或出具放行结论。",
    "- Verifier：独立设计检查方法，只审计插件已完成的验证过程和证据，报告明确的不足或违规。不运行验证、不修改候选、不提交。只有发现明确证据缺口时才可请求插件执行已授权的针对性补查，不得要求重跑完整验证。",
    "只有插件可在候选验证及审计满足目标和约束后推进本地稳定分支，且不得推送。候选失败或证据不足时保留原稳定版本和失败依据；环境故障或没有完整候选则报告阻塞。",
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
      source.includes("阻塞升级与红线授权") ||
      /(?:producers,schedulers,consumers,verifiers|\.rsi\/issues|^- (?:生产者|调度者|消费者|验证者)：)/m.test(source));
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
