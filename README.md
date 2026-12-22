# RSI Workflow — Paseo 插件 & 共享原子 LLM Wiki MCP

基于 Paseo 插件机制实现的 **主会话只读取证，Worker ↔ Verifier 独立协作** 协作工作流插件与多项目共享 **LLM Wiki MCP** 服务，全程在 Paseo 前端界面操作，无需命令行。

用户询问进度或验收结果时，主会话通过 `rsi_get_workflow_status` 定位两个 worktree，自行只读核查 `task.md`、`.rsi-evidence.md`、提交及日志。双方只互相交接，不向主会话报送结果或求助。遇到阻塞先记录再暂停，用户确认后通过任务刷新补充信息。启动及确认后的任务刷新仍由插件下发。

## 核心能力

1. **主会话驱动的三角色 Worktree 隔离协作**：
   - 在项目安装 `CLAUDE.md` 后，直接在**项目主会话的对话**中与 AI 反复讨论并敲定「精确的任务详情」和「如何验证的详情」；
   - 用户确认后，**主会话自动调用内置的 `rsi-workflow` MCP 工具（`rsi_launch_workflow`）**，在 Paseo 中创建两个 git worktree 隔离工作区及命名会话 `worker`、`verifier`（默认继承主会话模型，可按角色覆盖）；
   - 自动写入双侧 `task.md`（含执行双方 Agent ID / Worktree 路径 / 分支）并同步更新双侧 `CLAUDE.md` 中的任务文件位置；
   - 后续主会话中修正任务或验收标准后，**主会话自动调用 `rsi_refresh_task`** 同步刷新双方 `task.md` 并通知双方重读；工作区 `RSI 面板` 负责实时展示状态、会话跳转与可选手动兜底。
2. **多项目共享、由项目 Subagent 直接驱动的原子 LLM Wiki MCP（完整落实 Karpathy LLM Wiki 三层思想，彻底无 60s 超时且不污染 Paseo workspace 列表）**：
   - 默认存储于 `~/.rsi-wiki`（可在设置页修改），采用三层结构：**不可变原始层**（`raw/assets/sha256/`）+ **编译知识层**（`cards/`、`concepts/` 跨项目概念综合页、`skills/`、`index.md`、`log.md`）+ **规则层**（`SCHEMA.md` + 后台规则闸门）；
   - **项目侧 Subagent 驱动检索**：`worker` / `verifier` 派发自己的 subagent，直接调用毫秒级只读 MCP 工具（`wiki_list_index` / `wiki_query` → `wiki_get_card` / `wiki_get_concept` / `wiki_get_skill`）顺着卡片间的 `extends / supersedes / contradicts / related` 关系链追溯历史做法、效果、证据与 skills，结束后由 agent harness 自动回调父会话；
   - **项目侧 Subagent 驱动写入与建链（两阶段轻量事务，永不超时、不新建 Paseo workspace）**：
     1. subagent 调用 `wiki_begin_ingest`（传入本机 `effectFiles`、`evidenceFiles` 与可选 `externalSkillFiles`），毫秒级把文件和主库快照暂存进隔离目录（此时主库丝毫未动）；
     2. subagent 自己在隔离目录编译四段式卡片、引用或新建 `skills/<slug>/SKILL.md`、建立双向卡片关系并更新概念页；
     3. subagent 调用 `wiki_commit_ingest` 运行规则闸门（强制四段式完整、关系无断链、零悬空 skill/归档文件/概念页），不通过即当场修正重试，通过后一次性原子提交并清理隔离目录；
   - **内部整理不对外暴露 MCP 接口**：保持后台按阈值自动触发 + 前端手动触发，每次整理新建独立 Paseo workspace 运行 `wiki-organizer` 会话，结合 `MERGE_CANDIDATES.json` 与 `LINT_HINTS.json` 合并卡片、清理悬空与更新概念页，结束后经规则闸门原子提交。
3. **项目安装**：
   - 在 Paseo 前端侧边栏 `RSI Workflow -> 项目安装` 或工作区面板一键安装；
   - 目标项目如已有 `CLAUDE.md`，先备份为 `CLAUDE.md.bak`（已有则带时间戳备份）再写入内置 `CLAUDE.md`（包含元工作流、三条角色工作约束和三条红线）。

## 在 Paseo 前端安装与使用

1. 打开 Paseo 桌面端 **Settings → Plugins**，开启插件功能。
2. 点击添加本地插件目录，选择：
   `/home/liu/projects/rsi-workflow`
   （或推送到 GitHub 后直接安装 `github:justforyou16007/<repo>`）。
3. 启用后即可在 Paseo 界面直接使用：
   - 左侧边栏 **RSI Workflow**：管理所有工作流、给项目安装 `CLAUDE.md`、检索共享 LLM Wiki 与手动触发整理。
   - 任意工作区右上角 **RSI** 按钮（或输入框 `/rsi-panel`、`/rsi-install`）：确认需求后创建 `worker` & `verifier` 或同步刷新 `task.md`。
   - **Settings → Plugins → rsi-workflow**：配置共享 Wiki 目录、MCP 端口、自动整理阈值与各角色模型覆盖。

## 本地校验与测试

```bash
npm install
npm run typecheck
npm test
```
