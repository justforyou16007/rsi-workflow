import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RsiSettingsValues } from "../../shared/settings.js";
import type { WikiOrganizeRun } from "../../shared/types.js";
import type { ServerPaseoApi } from "../paseo-types.js";
import { resolveAutoModeId } from "../workflow/provider-resolver.js";
import { atomicWriteJson, withAtomicLock } from "./lock.js";
import { SharedWikiStore, type StagingSnapshot } from "./store.js";

const ORGANIZE_WORKSPACE_TITLE = "LLM Wiki Organizer";

async function resolveOrganizerProvider(
  paseo: ServerPaseoApi,
  override?: string,
): Promise<string> {
  const cleaned = override?.trim();
  if (cleaned) {
    return cleaned;
  }
  try {
    const listed = await paseo.agents.list({ page: { limit: 20 } });
    for (const entry of listed.entries) {
      if (entry.agent.provider && entry.agent.model) {
        return `${entry.agent.provider}/${entry.agent.model}`;
      }
      if (entry.agent.provider) {
        return entry.agent.provider;
      }
    }
  } catch {
    // Fall through to available provider catalog.
  }
  try {
    const available = await paseo.providers.listAvailable();
    const first = available.providers[0];
    if (first) {
      const modelsRes = await paseo.providers.listModels(first.provider);
      const modelList = modelsRes.models ?? [];
      const defaultModel = modelList.find((m) => m.isDefault) ?? modelList[0];
      if (defaultModel) {
        return `${first.provider}/${defaultModel.id}`;
      }
      return first.provider;
    }
  } catch {
    // Fall through to safe default.
  }
  return "claude";
}

interface PersistedOrganizeState {
  activeRun: WikiOrganizeRun | null;
  activeSnapshot: StagingSnapshot | null;
  recentRuns: WikiOrganizeRun[];
  /**
   * Timestamp of the most recent organize trigger (auto-count, auto-interval, or manual).
   * Periodic auto-organize counts from this anchor (or from first unorganized change if never triggered),
   * never on a fixed wall-clock schedule, and always skips when there are no pending changes.
   */
  lastTriggeredAt: string | null;
  /**
   * Single reusable Paseo workspace & organizer agent pinned to `<wikiRoot>`
   * so repeated organize runs never spawn new Projects or Workspaces in Paseo.
   */
  persistentWorkspaceId: string | null;
  persistentWorkspaceDir: string | null;
  persistentAgentId: string | null;
}

const DEFAULT_ORGANIZE_STATE: PersistedOrganizeState = {
  activeRun: null,
  activeSnapshot: null,
  recentRuns: [],
  lastTriggeredAt: null,
  persistentWorkspaceId: null,
  persistentWorkspaceDir: null,
  persistentAgentId: null,
};

function normalizeDirPath(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function buildOrganizerPrompt(snapshot: StagingSnapshot, wikiRoot: string): string {
  return [
    `# Shared LLM Wiki 定期体检与整理任务 — ${snapshot.runId}（Karpathy LLM Wiki Lint & Curate）`,
    "",
    `本次整理的**隔离快照目录**是：\`${snapshot.stagingDir}\`（主库路径：\`${wikiRoot}\`，快照基线版本：\`v${snapshot.baseVersion}\`）。`,
    `注意：虽然你的工作区根目录在 \`${wikiRoot}\`，但**本次整理的所有读写都必须严格限定在隔离快照目录 \`${snapshot.stagingDir}\` 内**，**严禁直接修改主库根目录下的 \`cards/\`、\`concepts/\`、\`skills/\`、\`index.md\`、\`meta/\` 或删除任何 \`raw/assets/\` 归档文件**！`,
    `请先阅读该隔离快照目录里的 \`${path.join(snapshot.stagingDir, "SCHEMA.md")}\`、\`${path.join(snapshot.stagingDir, "index.md")}\`、\`${path.join(snapshot.stagingDir, "MERGE_CANDIDATES.json")}\` 和 \`${path.join(snapshot.stagingDir, "LINT_HINTS.json")}\`。`,
    "你完成本轮回答后，插件后台会自动对隔离快照目录运行规则格式闸门，校验全部通过后原子合并回主库并自动清理快照目录（整理期间其他项目并发写入的新卡片会自动保留，不会冲突丢失）。",
    "",
    "## 必须完成的整理项（严格落实 Karpathy LLM Wiki 思想）",
    "",
    "1. **优先审查 `MERGE_CANDIDATES.json`（共享相同归档文件或相同 skill 的卡片组）**：",
    "   - 阅读同组卡片，如果它们解决的是同一类问题、引用同一份归档文件（`sha256` 相同）或使用同一个 skill 处理重叠场景，将它们**合并**为一张更凝练、无冗余的规范卡片；",
    "   - 合并时保留所有关键问题背景与方案步骤，把被合并卡片的所有唯一 `skillRefs`、`effectAssets`、`evidenceAssets`、`tags`、`relations` 合并到保留卡片中，并在 frontmatter 的 `mergedFrom` 中记录被合并的旧卡片 ID，然后删除隔离目录里已被完全吸收的旧卡片文件；",
    "   - 删除旧卡片前，务必检查隔离目录内其他卡片和 `concepts/*.md` 里是否还有指向旧卡片 ID 的 `relations` 或 `cardIds`，全部改指向合并后的新卡片 ID（否则后台断链检查会拦截提交）；",
    "   - 如果同组卡片虽然共用 skill/文件但属于不同问题，不要强行合并，而是为它们补充明确的 `relations`（`extends` / `supersedes` / `contradicts` / `related`）。",
    "",
    "2. **审查 `LINT_HINTS.json` 并执行 Karpathy LLM Wiki 全库健康维护（零悬空节点铁律）**：",
    "   - **悬空 Skill（`danglingSkills`）**：LLM Wiki 只能以卡片为入口索引，任何未被任何存活卡片引用的 skill 都不允许存在；请将其关联到适用卡片的 `skillRefs`，或若已被合并/废弃则直接删除隔离目录里对应的 `skills/<slug>/` 目录；",
    "   - **悬空归档文件（`danglingAssets`）**：检查 `danglingAssets` 列表，若存在未被引用的历史归档文件，尽量追溯并关联到对应卡片的 `effectAssets`/`evidenceAssets`；同时在合并/删卡时务必保留所有被合并卡片原有的归档文件，否则后台闸门会拦截；",
    "   - **空概念页（`emptyConcepts`）**：每个 `concepts/<slug>.md` 必须至少关联 1 张存活卡片，无关联卡片的概念页必须补充有效 `cardIds` 或删除；",
    "   - **孤立卡片（`orphanCardIds`）**：阅读孤立卡片，寻找语义相关的卡片建立明确的 `relations` 关联，并挂入对应的 `concepts/<slug>.md`；",
    "   - **未对称关系（`asymmetricRelations`）**：为单向的 `related` 关系补全双向链接；",
    "   - **矛盾与过时核查（`unresolvedContradictions`）**：检查存在 `contradicts` 关系的卡片或被更新证据推翻的旧结论，更新结论说明，明确标出 `supersedes` 或适用边界差异；",
    "   - **提炼跨项目概念综合页（`suggestedConceptsBySkill` 与 `concepts/*.md`）**：对反复出现、跨项目共享的主题或高频 skill，创建或更新 `concepts/<slug>.md` 综合页，梳理该主题的演进脉络、当前推荐方案、已知陷阱与关联卡片；",
    "   - **Skill 精炼与去重**：检查 `skills/*/SKILL.md`，合并内容高度重复的 skill 文档，同步更新所有引用卡片的 `skillRefs`，并**删除隔离目录中已被合并替代的旧 `skills/<slug>/` 目录**。",
    "",
    "3. **严格遵守后台规则闸门硬约束（不满足会拒绝整批提交）**：",
    `   - 所有文件改动必须写入隔离目录 \`${snapshot.stagingDir}\` 下对应的 \`cards/\`、\`concepts/\`、\`skills/\`；`,
    "   - 每张 `cards/<id>.md` 顶部必须有合法 JSON frontmatter，且 `id` 与文件名 `<id>` 一致；",
    "   - 正文必须严格保留 4 个非空二级标题：`## 问题`、`## 解决方案`、`## 效果`、`## 证据`；",
    "   - `skillRefs` 至少 1 项且对应 `skills/<slug>/SKILL.md` 真实存在；**并且反过来，存活的每一个 `skills/<slug>/SKILL.md` 都必须至少被 1 张存活卡片引用（零悬空 skill）**；",
    "   - `effectAssets` 与 `evidenceAssets` 各至少 1 项且 `archivedRelPath` 真实存在；**且原本被引用的任何归档文件不得在合并后变成 0 引用（零悬空证据/效果文件）**；",
    "   - 所有卡片 `relations` 的 `targetId` 与所有概念页 `cardIds` 必须指向真实存在的卡片（严禁断链或自指），且每个概念页 `cardIds` 非空。",
    "",
    "4. **输出整理报告**：",
    `   - 在隔离目录写入 \`${path.join(snapshot.stagingDir, "ORGANIZE_REPORT.md")}\`，清楚列出：合并了哪些卡片、建立了哪些新关系、处理了哪些孤立卡/矛盾卡、新增或更新了哪些 \`concepts/\` 综合页和 \`skills/\` 文档。`,
    "   - 完成后给出简洁的文字总结即可结束本轮。",
  ].join("\n");
}

export class WikiOrganizerService {
  private readonly stateDir: string;
  private readonly statePath: string;
  private inMemoryState: PersistedOrganizeState | null = null;

  constructor(
    private readonly getStore: () => SharedWikiStore,
    private readonly getSettings: () => Promise<RsiSettingsValues>,
    stateDir = path.join(os.homedir(), ".rsi-workflow"),
  ) {
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, "organize-state.json");
  }

  private async loadState(): Promise<PersistedOrganizeState> {
    if (this.inMemoryState) {
      return this.inMemoryState;
    }
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedOrganizeState>;
      const recentRuns = Array.isArray(parsed.recentRuns) ? parsed.recentRuns : [];
      this.inMemoryState = {
        activeRun: parsed.activeRun ?? null,
        activeSnapshot: parsed.activeSnapshot ?? null,
        recentRuns,
        lastTriggeredAt:
          parsed.lastTriggeredAt ??
          parsed.activeRun?.startedAt ??
          recentRuns[0]?.startedAt ??
          null,
        persistentWorkspaceId: parsed.persistentWorkspaceId ?? null,
        persistentWorkspaceDir: parsed.persistentWorkspaceDir ?? null,
        persistentAgentId: parsed.persistentAgentId ?? null,
      };
    } catch {
      this.inMemoryState = { ...DEFAULT_ORGANIZE_STATE, recentRuns: [] };
    }
    return this.inMemoryState;
  }

  private async saveState(state: PersistedOrganizeState): Promise<void> {
    this.inMemoryState = state;
    await mkdir(this.stateDir, { recursive: true });
    await atomicWriteJson(this.statePath, state);
  }

  async getStatus(): Promise<{
    activeRun: WikiOrganizeRun | null;
    recentRuns: WikiOrganizeRun[];
  }> {
    const state = await this.loadState();
    return {
      activeRun: state.activeRun,
      recentRuns: state.recentRuns,
    };
  }

  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicGetPaseo: (() => ServerPaseoApi | null) | null = null;
  private periodicDisposed = false;

  /**
   * Starts a dynamic timer that schedules periodic auto-organize relative to the last
   * organize trigger time (never a fixed wall-clock schedule). If no changes occurred
   * since the last organize (`cardsSinceLastOrganize <= 0`), it does NOT trigger.
   */
  startPeriodicScheduler(getPaseo: () => ServerPaseoApi | null): () => void {
    this.periodicDisposed = false;
    this.periodicGetPaseo = getPaseo;
    void this.reschedulePeriodicCheck();
    return () => {
      this.periodicDisposed = true;
      this.periodicGetPaseo = null;
      if (this.periodicTimer) {
        clearTimeout(this.periodicTimer);
        this.periodicTimer = null;
      }
    };
  }

  /**
   * Recomputes the next check delay relative to `lastTriggeredAt` (or `lastOrganizedAt` /
   * `registry.updatedAt`) and arms a single `setTimeout`. Call whenever settings change,
   * a card is ingested, or an organize run is triggered/completed.
   */
  async reschedulePeriodicCheck(): Promise<void> {
    if (this.periodicDisposed || !this.periodicGetPaseo) {
      return;
    }
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }

    const settings = await this.getSettings();
    if (!settings.autoOrganizeEnabled) {
      return;
    }

    const state = await this.loadState();
    const intervalMs = Math.max(
      1_000,
      Math.round(settings.autoOrganizeIntervalHours * 60 * 60 * 1000),
    );
    // Cap individual setTimeout delay to <= 1 hour (also avoids 32-bit timer overflow)
    // and re-evaluate cleanly on wakeup.
    const maxTimerSliceMs = 60 * 60 * 1000;

    let delayMs: number;
    const anchorIso = state.lastTriggeredAt;
    if (anchorIso && Number.isFinite(Date.parse(anchorIso))) {
      const remaining = Date.parse(anchorIso) + intervalMs - Date.now();
      delayMs = remaining <= 0 ? 5_000 : Math.min(remaining, maxTimerSliceMs);
    } else {
      // Never triggered before: inspect registry to see if there are already unorganized changes.
      try {
        const reg = await this.getStore().getRegistrySnapshot();
        if (reg.cardsSinceLastOrganize >= 1) {
          const fallbackAnchor = reg.lastOrganizedAt ?? reg.updatedAt;
          const remaining = Date.parse(fallbackAnchor) + intervalMs - Date.now();
          delayMs = remaining <= 0 ? 5_000 : Math.min(remaining, maxTimerSliceMs);
        } else {
          // No changes yet: do not fire on a fixed schedule; card insert will re-arm.
          return;
        }
      } catch {
        return;
      }
    }

    this.periodicTimer = setTimeout(() => {
      this.periodicTimer = null;
      void this.runPeriodicCheckOnce();
    }, delayMs);
    this.periodicTimer.unref?.();
  }

  /**
   * Executes one periodic check:
   * - If auto-organize is disabled, an organize run is already active, or NO changes have
   *   happened since the last organize (`cardsSinceLastOrganize <= 0`), does nothing.
   * - Otherwise checks elapsed time since `lastTriggeredAt` (the last organize trigger,
   *   whether manual, count-based, or interval-based). Only triggers when elapsed >= interval.
   */
  async runPeriodicCheckOnce(paseoOverride?: ServerPaseoApi | null): Promise<WikiOrganizeRun | null> {
    const settings = await this.getSettings();
    if (!settings.autoOrganizeEnabled) {
      return null;
    }
    const state = await this.loadState();
    if (state.activeRun && state.activeRun.status === "running") {
      return null;
    }

    const reg = await this.getStore().getRegistrySnapshot();
    // Strict rule: if no changes occurred since last organize, DO NOT organize.
    if (reg.cardsSinceLastOrganize <= 0) {
      return null;
    }

    const anchorIso = state.lastTriggeredAt ?? reg.lastOrganizedAt ?? reg.updatedAt;
    const anchorMs = Date.parse(anchorIso);
    const intervalMs = settings.autoOrganizeIntervalHours * 60 * 60 * 1000;
    if (!Number.isFinite(anchorMs) || Date.now() - anchorMs < intervalMs) {
      await this.reschedulePeriodicCheck();
      return null;
    }

    const paseo = paseoOverride ?? this.periodicGetPaseo?.() ?? null;
    if (!paseo) {
      // PaseoApi not captured yet; retry later without resetting anchor.
      await this.reschedulePeriodicCheck();
      return null;
    }

    return this.triggerOrganize(paseo, "auto-interval");
  }

  async maybeAutoTrigger(
    paseo: ServerPaseoApi,
    insertInfo: {
      cardsSinceLastOrganize: number;
      lastOrganizedAt: string | null;
    },
  ): Promise<WikiOrganizeRun | null> {
    const settings = await this.getSettings();
    if (!settings.autoOrganizeEnabled) {
      return null;
    }
    if (insertInfo.cardsSinceLastOrganize <= 0) {
      return null;
    }
    const state = await this.loadState();
    if (state.activeRun && state.activeRun.status === "running") {
      return null;
    }

    if (insertInfo.cardsSinceLastOrganize >= settings.autoOrganizeCardThreshold) {
      return this.triggerOrganize(paseo, "auto-count");
    }

    const anchorIso = state.lastTriggeredAt ?? insertInfo.lastOrganizedAt;
    if (anchorIso) {
      const elapsedHours = (Date.now() - Date.parse(anchorIso)) / (1000 * 60 * 60);
      if (Number.isFinite(elapsedHours) && elapsedHours >= settings.autoOrganizeIntervalHours) {
        return this.triggerOrganize(paseo, "auto-interval");
      }
    }

    // Changes exist but haven't hit threshold or interval yet -> ensure relative timer is armed.
    await this.reschedulePeriodicCheck();
    return null;
  }

  /**
   * Ensures a SINGLE stable Paseo Project + Workspace + Organizer Session pinned at `<wikiRoot>`.
   * - Reuses existing active workspace at `<wikiRoot>` via `workspaces.list` / `workspaces.open`
   *   so repeated organize triggers NEVER create new Projects or Workspaces in Paseo.
   * - Reuses the existing active `wiki-organizer` agent inside that workspace by sending the new
   *   organize prompt to it (only creating a fresh agent if none exists or it was archived/closed).
   */
  private async ensureSingleOrganizerSession(
    paseo: ServerPaseoApi,
    state: PersistedOrganizeState,
    wikiRoot: string,
    provider: string,
    runId: string,
    prompt: string,
  ): Promise<{ workspaceId: string; agentId: string }> {
    const targetNorm = normalizeDirPath(wikiRoot);

    // 1. Find or open the single workspace rooted at `<wikiRoot>`.
    let workspaceId: string | null = null;

    // First verify cached workspaceId if wikiRoot hasn't changed.
    if (
      state.persistentWorkspaceId &&
      state.persistentWorkspaceDir &&
      normalizeDirPath(state.persistentWorkspaceDir) === targetNorm
    ) {
      try {
        const refreshed = await paseo.workspaces.ref(state.persistentWorkspaceId).refresh();
        if (refreshed && !refreshed.archivingAt) {
          workspaceId = refreshed.id;
        }
      } catch {
        workspaceId = null;
      }
    }

    // Second, scan existing active workspaces at `<wikiRoot>` so we never duplicate even after state reset.
    if (!workspaceId) {
      try {
        const listed = await paseo.workspaces.list({ page: { limit: 100 } });
        const matched = listed.entries.find(
          (w) =>
            !w.archivingAt &&
            w.workspaceDirectory &&
            normalizeDirPath(w.workspaceDirectory) === targetNorm,
        );
        if (matched) {
          workspaceId = matched.id;
        }
      } catch {
        // Fall through to open/create.
      }
    }

    // Third, open (which reuses existing active workspace for cwd or creates exactly one).
    if (!workspaceId) {
      const opened = await paseo.workspaces.open(wikiRoot);
      workspaceId = opened.id;
      await opened.setTitle(ORGANIZE_WORKSPACE_TITLE).catch(() => {});
    }

    // 2. Find or reuse the single `wiki-organizer` agent inside that workspace.
    //    If an older organizer agent was created in a non-auto mode (e.g. "default"),
    //    archive it and recreate in auto mode so organize runs never stall for approval.
    const autoModeId = await resolveAutoModeId(paseo, provider, wikiRoot);
    const isNonAutoMode = (modeId: string | null | undefined): boolean => {
      if (!autoModeId) return false;
      const m = (modeId ?? "").trim().toLowerCase();
      return !m || m === "default" || m === "plan";
    };

    let reusableAgentId: string | null = null;
    let staleNonAutoAgentId: string | null = null;

    if (state.persistentAgentId) {
      try {
        const refreshed = await paseo.agents.ref(state.persistentAgentId).refresh();
        if (
          refreshed &&
          !refreshed.agent.archivedAt &&
          refreshed.agent.status !== "closed" &&
          refreshed.agent.workspaceId === workspaceId
        ) {
          if (isNonAutoMode(refreshed.agent.currentModeId)) {
            staleNonAutoAgentId = refreshed.agent.id;
          } else {
            reusableAgentId = refreshed.agent.id;
          }
        }
      } catch {
        reusableAgentId = null;
      }
    }

    if (!reusableAgentId && !staleNonAutoAgentId) {
      try {
        const agentsRes = await paseo.agents.list({ page: { limit: 100 } });
        const found = agentsRes.entries.find(
          (entry) =>
            entry.agent.workspaceId === workspaceId &&
            !entry.agent.archivedAt &&
            entry.agent.status !== "closed" &&
            (entry.agent.labels?.rsiRole === "wiki-organizer" ||
              entry.agent.title === "wiki-organizer"),
        );
        if (found) {
          if (isNonAutoMode(found.agent.currentModeId)) {
            staleNonAutoAgentId = found.agent.id;
          } else {
            reusableAgentId = found.agent.id;
          }
        }
      } catch {
        // Fall through to create a fresh agent in the single workspace.
      }
    }

    if (reusableAgentId) {
      await paseo.agents.ref(reusableAgentId).send(prompt);
      return { workspaceId, agentId: reusableAgentId };
    }

    if (staleNonAutoAgentId) {
      await paseo.agents.ref(staleNonAutoAgentId).archive().catch(() => {});
    }

    const createdAgent = await paseo.workspaces.ref(workspaceId).agents.create({
      title: "wiki-organizer",
      config: {
        provider,
        ...(autoModeId ? { modeId: autoModeId } : {}),
      },
      prompt,
      labels: {
        rsiRole: "wiki-organizer",
        rsiOrganizeRunId: runId,
      },
    });
    return { workspaceId, agentId: createdAgent.id };
  }

  /**
   * Starts a new isolated organize run (NEVER exposed as an MCP tool):
   * 1. Snapshots the wiki under an exclusive lock into `<wikiRoot>/.runs/<runId>/` with MERGE_CANDIDATES + LINT_HINTS.
   * 2. Reuses ONE persistent Paseo Project + Workspace (`<wikiRoot>`) + `wiki-organizer` session.
   * 3. Records active run state so `agent.turn_ended` automatically validates and commits atomically.
   */
  async triggerOrganize(
    paseo: ServerPaseoApi,
    trigger: "auto-count" | "auto-interval" | "manual",
    providerOverride?: string,
  ): Promise<WikiOrganizeRun> {
    return withAtomicLock(this.stateDir, async () => {
      const state = await this.loadState();
      if (state.activeRun && state.activeRun.status === "running") {
        return state.activeRun;
      }

      const settings = await this.getSettings();
      const store = this.getStore();
      const runId = `org-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;
      const snapshot = await store.createStagingSnapshot(runId, "organize");
      const startedAt = new Date().toISOString();

      const provider = await resolveOrganizerProvider(
        paseo,
        providerOverride || settings.organizerProviderOverride,
      );

      const prompt = buildOrganizerPrompt(snapshot, store.rootDir);
      const { workspaceId, agentId } = await this.ensureSingleOrganizerSession(
        paseo,
        state,
        store.rootDir,
        provider,
        runId,
        prompt,
      );

      const run: WikiOrganizeRun = {
        runId,
        trigger,
        status: "running",
        baseVersion: snapshot.baseVersion,
        workspaceId,
        agentId,
        stagingDir: snapshot.stagingDir,
        candidateGroupCount: snapshot.mergeCandidates.length,
        startedAt,
        finishedAt: null,
        summary: null,
        error: null,
      };

      await this.saveState({
        activeRun: run,
        activeSnapshot: snapshot,
        recentRuns: [run, ...state.recentRuns.filter((r) => r.runId !== runId)].slice(0, 20),
        lastTriggeredAt: startedAt,
        persistentWorkspaceId: workspaceId,
        persistentWorkspaceDir: store.rootDir,
        persistentAgentId: agentId,
      });

      // Reset the periodic timer relative to THIS trigger timestamp (not a fixed schedule).
      void this.reschedulePeriodicCheck();

      return run;
    });
  }

  async handleOrganizerTurnEnded(
    agentId: string,
    outcomeKind: "completed" | "failed" | "canceled",
    outcomeError?: string,
  ): Promise<WikiOrganizeRun | null> {
    const initial = await this.loadState();
    if (!initial.activeRun || initial.activeRun.agentId !== agentId) {
      return null;
    }

    return withAtomicLock(this.stateDir, async () => {
      const state = await this.loadState();
      if (
        !state.activeRun ||
        !state.activeSnapshot ||
        state.activeRun.agentId !== agentId ||
        state.activeRun.status !== "running"
      ) {
        return null;
      }

      const now = new Date().toISOString();
      if (outcomeKind !== "completed") {
        const failedRun: WikiOrganizeRun = {
          ...state.activeRun,
          status: "failed",
          finishedAt: now,
          error: outcomeError ?? `Organizer turn ended with status: ${outcomeKind}`,
        };
        await this.saveState({
          ...state,
          activeRun: null,
          activeSnapshot: null,
          recentRuns: [
            failedRun,
            ...state.recentRuns.filter((r) => r.runId !== failedRun.runId),
          ].slice(0, 20),
        });
        return failedRun;
      }

      try {
        const result = await this.getStore().commitOrganizeSnapshot(state.activeSnapshot);
        // Clean up temporary snapshot directory after successful commit so `.runs/` stays tidy.
        await this.getStore().cleanupStagingSnapshot(state.activeSnapshot.stagingDir);
        const finishedRun: WikiOrganizeRun = {
          ...state.activeRun,
          status: result.conflicts.length > 0 ? "conflict" : "committed",
          finishedAt: now,
          summary: result.summary,
          error:
            result.conflicts.length > 0
              ? result.conflicts.map((c) => `${c.cardId}: ${c.reason}`).join("; ")
              : null,
        };
        await this.saveState({
          ...state,
          activeRun: null,
          activeSnapshot: null,
          recentRuns: [
            finishedRun,
            ...state.recentRuns.filter((r) => r.runId !== finishedRun.runId),
          ].slice(0, 20),
        });
        void this.reschedulePeriodicCheck();
        return finishedRun;
      } catch (error) {
        const failedRun: WikiOrganizeRun = {
          ...state.activeRun,
          status: "failed",
          finishedAt: now,
          error: error instanceof Error ? error.message : String(error),
        };
        await this.saveState({
          ...state,
          activeRun: null,
          activeSnapshot: null,
          recentRuns: [
            failedRun,
            ...state.recentRuns.filter((r) => r.runId !== failedRun.runId),
          ].slice(0, 20),
        });
        void this.reschedulePeriodicCheck();
        return failedRun;
      }
    });
  }
}
