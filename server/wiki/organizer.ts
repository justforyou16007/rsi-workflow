import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { RsiSettingsValues } from "../../shared/settings.js";
import type { WikiOrganizeRun } from "../../shared/types.js";
import { atomicWriteJson, withAtomicLock } from "./lock.js";
import { SharedWikiStore, type OrganizeSnapshot } from "./store.js";

interface PersistedOrganizeState {
  activeRun: WikiOrganizeRun | null;
  activeSnapshot: OrganizeSnapshot | null;
  recentRuns: WikiOrganizeRun[];
}

const DEFAULT_ORGANIZE_STATE: PersistedOrganizeState = {
  activeRun: null,
  activeSnapshot: null,
  recentRuns: [],
};

export function buildOrganizerPrompt(snapshot: OrganizeSnapshot, wikiRoot: string): string {
  return [
    "# Shared LLM Wiki 整理任务（参考 Karpathy LLM Wiki 规范）",
    "",
    `你正在一个**隔离的快照目录**中整理共享 LLM Wiki：\`${snapshot.stagingDir}\`（主库路径：\`${wikiRoot}\`，快照基线版本：\`v${snapshot.baseVersion}\`）。`,
    "请只修改当前快照目录下的 `cards/*.md`、`skills/*/SKILL.md`、`ORGANIZE_REPORT.md`，**严禁直接修改主库目录或删除任何归档文件**。",
    "你完成本轮回答后，插件后台会自动加锁校验所有卡片并把改动原子合并回主库（整理期间其他项目新插入的卡片会自动保留，不会冲突丢失）。",
    "",
    "## 必须完成的整理项",
    "",
    "1. **优先检查 `MERGE_CANDIDATES.json`（共享相同归档文件或相同 skill 的卡片组）**：",
    "   - 阅读同组卡片，若它们描述同一类问题、引用同一份归档文件（`sha256` 相同）或使用同一个 skill 解决重叠场景，将它们合并为一张更清晰、无冗余的规范卡片。",
    "   - 合并时保留所有关键问题上下文、完整解决方案步骤，并把被合并卡片的所有唯一 `skillRefs`、`effectAssets`、`evidenceAssets`、`tags` 全部合入保留卡片的 JSON frontmatter 与正文。",
    "   - 在合并后卡片的 frontmatter 中将原卡片 ID 记入 `mergedFrom`，并删除已被完全合并吸收的旧卡片文件。",
    "   - 若同组卡片虽然共用 skill/文件但属于不同独立问题，不要强行合并，而是互相写入 `relatedCards` 建立双向交叉引用。",
    "",
    "2. **Karpathy LLM Wiki 常规策展与健康维护**：",
    "   - **Skill 整理**：检查 `skills/*/SKILL.md`，合并内容高度重复的 skill 文档，精炼步骤说明，并同步更新所有引用卡片的 `skillRefs` 和正文链接。",
    "   - **矛盾与过期清理**：若新卡片推翻或更新了旧卡片的结论，更新正文说明并记录关联，避免过时结论误导后续任务。",
    "   - **交叉引用与孤立卡片**：为语义相关但尚未互链的卡片补充 `relatedCards`，确保知识形成网状结构。",
    "",
    "3. **严格遵守卡片硬约束（否则后台校验将拒绝整批提交）**：",
    "   - 每张 `cards/<id>.md` 顶部必须保留合法的 JSON frontmatter，且 `id` 与文件名 `<id>` 一致。",
    "   - 正文必须严格保留 4 个二级标题且内容均非空：`## 问题`、`## 解决方案`、`## 效果`、`## 证据`。",
    "   - `skillRefs` 至少 1 项且每个 `slug` 必须存在于当前快照的 `skills/<slug>/SKILL.md`。",
    "   - `effectAssets` 与 `evidenceAssets` 各至少 1 项，且其 `archivedRelPath` 必须是原卡片已有的真实归档路径（不要编造路径）。",
    "",
    "4. **输出整理报告**：",
    "   - 在当前目录写入 `ORGANIZE_REPORT.md`，简明列出：合并了哪些卡片、整理了哪些 skill、新增了哪些交叉引用、发现了哪些矛盾或待人工关注项。",
    "   - 完成后给出简洁的文字总结即可结束本轮。",
  ].join("\n");
}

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
    // Fall through to provider catalog lookup.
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
    // Fall through to safe fallback.
  }
  return "claude";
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
      const parsed = JSON.parse(raw) as PersistedOrganizeState;
      this.inMemoryState = {
        activeRun: parsed.activeRun ?? null,
        activeSnapshot: parsed.activeSnapshot ?? null,
        recentRuns: Array.isArray(parsed.recentRuns) ? parsed.recentRuns : [],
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
    const state = await this.loadState();
    if (state.activeRun && state.activeRun.status === "running") {
      return null;
    }

    if (insertInfo.cardsSinceLastOrganize >= settings.autoOrganizeCardThreshold) {
      return this.triggerOrganize(paseo, "auto-count");
    }

    if (insertInfo.cardsSinceLastOrganize >= 1 && insertInfo.lastOrganizedAt) {
      const elapsedHours =
        (Date.now() - Date.parse(insertInfo.lastOrganizedAt)) / (1000 * 60 * 60);
      if (elapsedHours >= settings.autoOrganizeIntervalHours) {
        return this.triggerOrganize(paseo, "auto-interval");
      }
    }

    return null;
  }

  /**
   * Starts a new isolated organize run:
   * 1. Snapshots the wiki under an exclusive lock into `.organize-runs/<runId>/`.
   * 2. Creates a dedicated Paseo workspace + organizer agent on that snapshot directory.
   * 3. Records active run state so `agent.turn_ended` automatically commits atomically.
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
      const snapshot = await store.createOrganizeSnapshot(runId);
      const startedAt = new Date().toISOString();

      const provider = await resolveOrganizerProvider(
        paseo,
        providerOverride || settings.organizerProviderOverride,
      );

      const workspace = await paseo.workspaces.create({
        title: `wiki-organize · ${runId}`,
        source: {
          kind: "directory",
          path: snapshot.stagingDir,
        },
      });

      const prompt = buildOrganizerPrompt(snapshot, store.rootDir);
      const agent = await workspace.agents.create({
        title: "wiki-organizer",
        config: {
          provider,
        },
        prompt,
        labels: {
          rsiRole: "wiki-organizer",
          rsiOrganizeRunId: runId,
        },
      });

      const run: WikiOrganizeRun = {
        runId,
        trigger,
        status: "running",
        baseVersion: snapshot.baseVersion,
        workspaceId: workspace.id,
        agentId: agent.id,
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
      });

      return run;
    });
  }

  /**
   * Called from `server.on("agent.turn_ended")` when the organizer agent finishes its turn.
   * Atomically validates and commits staged changes back into the shared wiki store.
   */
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
          activeRun: null,
          activeSnapshot: null,
          recentRuns: [
            finishedRun,
            ...state.recentRuns.filter((r) => r.runId !== finishedRun.runId),
          ].slice(0, 20),
        });
        return finishedRun;
      } catch (error) {
        const failedRun: WikiOrganizeRun = {
          ...state.activeRun,
          status: "failed",
          finishedAt: now,
          error: error instanceof Error ? error.message : String(error),
        };
        await this.saveState({
          activeRun: null,
          activeSnapshot: null,
          recentRuns: [
            failedRun,
            ...state.recentRuns.filter((r) => r.runId !== failedRun.runId),
          ].slice(0, 20),
        });
        return failedRun;
      }
    });
  }
}
