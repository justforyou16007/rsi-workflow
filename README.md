# RSI Workflow — Paseo 插件 & 共享原子 LLM Wiki MCP

默认使用**项目演进**。主会话和用户讨论目标，用户在 Paseo 工作区的 RSI 面板确认启动。主会话回答进度时只读 `.rsi/issues/`、`.rsi/evidence/`、`.rsi/runtime.json` 和 Git，不联系执行角色。

## 三份文件如何分工

- `CLAUDE.md`：定义工作方法。每次创建演进角色会话，插件从主项目重新读取 `## 元工作流`、`## 角色工作约束` 和 `## 红线`，不要求先提交。`## 主会话职责` 不注入执行角色。缺失的章节使用内置默认值。
- `.rsi/goals.md`：只写演进方向、优先级、衡量方式和约束，不写角色操作步骤。
- `.rsi/roles/<角色族>/<名称>.md`：只写该角色擅长什么、负责什么。启动前配置，角色不得覆盖项目红线。

从 0.0.x 升级：在项目安装页备份并重新安装指南，核对自定义红线及备份中的其他项目规则，再新建主会话。重装会替换指南正文，保留 `## 红线` 章节；检测到旧双角色模板时，演进会话改用新版通用工作方法。

## 启动项目演进

1. 在可信 Git 仓库中准备一个已有、未在任何工作树检出的本地分支，例如 `evolution`。项目应已配置 Git 提交身份；并发集成使用支持 `merge-tree --write-tree` 的 Git。
2. 在 **RSI 面板 → 项目演进** 填写分支、集成命令和目标，点击启动并再次确认。命令在干净的临时目录运行，需自行包含依赖准备，例如 `npm ci && npm test`。它以宿主账户执行，不是安全沙箱；不要填写凭据。授权仅限本地推进，不推送。
3. 目标示例（唯一文件 `.rsi/goals.md`，P0 优先）：

```markdown
## G001 [P0] 计算正确性
准确率不得低于 95%，不得修改评测数据。
## G002 [P1] 提高吞吐量
在相同硬件和输入下运行 benchmark，期望达到 1000 tokens/s。
```

仅保存目标不会回审旧单或触发生产。首次启动、手动扫描和成功推进分支会触发生产；同一批次的合入合并为一次最新版本扫描。暂停阻止新派发和合入，不强杀在跑的命令。插件重载后需重新确认启动，按 OPEN 单继续处理，不恢复旧会话执行位置。

### 角色和证据

`.rsi/roles/{producers,schedulers,consumers,verifiers}/` 每个 Markdown 文件定义一个角色，空目录在启动时生成 `general.md`，文件名为角色名。启动前可自行配置。生产者仅在无远端的独立 Git 副本取证，调度者核实证据后分类，同优先级按创建时间排序。不同消费者可并行，同一消费者一次处理一单，按方案分别创建分支和 worktree。独立验证者比较最新稳定版本和候选版本，确认实际改善且约束满足后运行集成命令；只有分支未变才推进到测试过的提交。

Issue 仅 OPEN/CLOSED。未完全解决时派生关联新单并附有效和无效动作、报告、集成日志。无可行方向则保留 OPEN；同一链连续未产生新版本时暂停自动重派，等待手动扫描或新版本。工作目录不干净时保留并在活动栏提示。请将项目本地 `.rsi/` 加入本地 Git 排除规则，避免将运行记录和证据提交到业务分支。角色指令和工作副本并非操作系统权限隔离。

## 兼容功能与共享 Wiki

1. **旧版单任务：主会话驱动的三角色 Worktree 隔离协作**：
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
   - **内部整理不对外暴露 MCP 接口**：保持后台按阈值自动触发 + 前端手动触发，复用固定的 Paseo workspace 运行 `wiki-organizer` 会话，结合 `MERGE_CANDIDATES.json` 与 `LINT_HINTS.json` 合并卡片、清理悬空与更新概念页，结束后经规则闸门原子提交。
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
   - 任意工作区右上角 **RSI** 按钮（或输入框 `/rsi-panel`、`/rsi-install`）：配置并启动项目演进，或查看旧版任务。
   - **Settings → Plugins → rsi-workflow**：配置共享 Wiki 目录、MCP 端口、自动整理阈值与各角色模型覆盖。

## 本地校验与测试

```bash
npm install
npm run typecheck
npm test
```
