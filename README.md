# RSI Workflow — Paseo 插件 & 共享原子 LLM Wiki MCP

基于 Paseo 插件机制实现的 **主会话 ↔ Worker ↔ Verifier** 协作工作流插件与多项目共享 **LLM Wiki MCP** 服务，全程在 Paseo 前端界面操作，无需命令行。

## 核心能力

1. **主会话驱动的三角色 Worktree 隔离协作**：
   - 在项目安装 `CLAUDE.md` 后，直接在**项目主会话的对话**中与 AI 反复讨论并敲定「精确的任务详情」和「如何验证的详情」；
   - 用户确认后，**主会话自动调用内置的 `rsi-workflow` MCP 工具（`rsi_launch_workflow`）**，在 Paseo 中创建两个 git worktree 隔离工作区及命名会话 `worker`、`verifier`（默认继承主会话模型，可按角色覆盖）；
   - 自动写入双侧 `task.md`（含三方真实 Agent ID / Worktree 路径 / 分支）并同步更新双侧 `CLAUDE.md` 中的任务文件位置；
   - 后续主会话中修正任务或验收标准后，**主会话自动调用 `rsi_refresh_task`** 同步刷新双方 `task.md` 并通知双方重读；工作区 `RSI 面板` 负责实时展示状态、会话跳转与可选手动兜底。
2. **多项目共享、Agent 驱动的原子 LLM Wiki MCP（完整落实 Karpathy LLM Wiki 三层思想）**：
   - 默认存储于 `~/.rsi-wiki`（可在设置页修改），采用三层结构：**不可变原始层**（`raw/assets/sha256/`）+ **Agent 持续编译层**（`cards/`、`concepts/` 跨项目概念综合页、`skills/`、`index.md`、`log.md`）+ **规则层**（`SCHEMA.md` + 后台格式闸门）；
   - **Agent 驱动检索（`wiki_query`）**：后台在只读快照上拉起轻量查询 Agent，按「读 `index.md` → 找卡片与概念页 → 顺着 `extends / supersedes / contradicts / related` 关系链追溯历史做法与演进 → 读关联 `skills/`」综合反馈结论；
   - **Agent 驱动写入与建链（`wiki_ingest`）**：调用方传入经验描述与本机效果/证据文件；规则先校验并按 SHA-256 归档本机文件，再由后台写入 Agent 在隔离快照中编译成四段式卡片、引用或新建 `skills/<slug>/SKILL.md`、建立卡片间双向关系并更新 `concepts/` 概念页；提交前由规则闸门强校验（不合格自动发回错误让 Agent 修正重试），最后原子合并回主库；
   - **内部整理不对外暴露 MCP 接口**：支持后端按阈值自动触发 + 前端手动触发；每次整理新建独立可见的 Paseo workspace 运行整理会话，结合 `MERGE_CANDIDATES.json`（共享文件/skill 合并候选）与 `LINT_HINTS.json`（孤立卡/单向断链/矛盾卡/建议概念页）执行全面体检并经规则闸门原子提交。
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
