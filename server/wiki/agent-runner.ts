import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { RsiSettingsValues } from "../../shared/settings.js";
import type { WikiAssetRef } from "../../shared/types.js";
import type { ServerPaseoApi } from "../paseo-types.js";
import { atomicWriteFile, expandHomePath } from "./lock.js";
import {
  normalizeSlug,
  parseSkillMarkdown,
  renderSkillMarkdown,
  type LocalFileInput,
} from "./schema.js";
import { SharedWikiStore, type StagingCommitResult } from "./store.js";

export interface ExternalSkillFileInput {
  path: string;
  slug?: string;
}

export interface WikiAgentQueryInput {
  question: string;
  project?: string;
}

export interface WikiAgentQueryOutput {
  mode: "agent" | "empty";
  wikiRoot: string;
  version: number;
  answer: string;
  cardCount: number;
  conceptCount: number;
  skillCount: number;
}

export interface WikiAgentIngestInput {
  project: string;
  authorRole: "worker" | "verifier" | "manual";
  experience: string;
  titleHint?: string;
  targetCardId?: string;
  tags?: string[];
  effectFiles: LocalFileInput[];
  evidenceFiles: LocalFileInput[];
  externalSkillFiles?: ExternalSkillFileInput[];
}

export interface WikiAgentIngestOutput {
  wikiRoot: string;
  commit: StagingCommitResult;
  archivedEffectAssets: WikiAssetRef[];
  archivedEvidenceAssets: WikiAssetRef[];
  importedSkillSlugs: string[];
  agentSummary: string;
}

export async function resolveWikiAgentProvider(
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

function inferSkillSlugFromPath(resolvedPath: string): string {
  const base = path.basename(resolvedPath);
  if (base.toLowerCase() === "skill.md") {
    return normalizeSlug(path.basename(path.dirname(resolvedPath)));
  }
  const stem = base.replace(/\.[^.]+$/, "");
  return normalizeSlug(stem);
}

async function loadExternalSkillFiles(
  files: ExternalSkillFileInput[],
): Promise<Array<{ slug: string; title: string; description: string; markdown: string; originalPath: string }>> {
  const imported: Array<{
    slug: string;
    title: string;
    description: string;
    markdown: string;
    originalPath: string;
  }> = [];
  const seenSlugs = new Set<string>();

  for (const item of files) {
    const resolved = expandHomePath(item.path);
    let info;
    try {
      info = await stat(resolved);
    } catch {
      throw new Error(`外部 skill 文件不存在或无法读取：${resolved}`);
    }
    if (!info.isFile()) {
      throw new Error(`外部 skill 路径不是普通文件：${resolved}`);
    }
    const raw = (await readFile(resolved, "utf8")).trim();
    if (!raw) {
      throw new Error(`外部 skill 文件内容为空：${resolved}`);
    }
    const slug = item.slug?.trim()
      ? normalizeSlug(item.slug)
      : inferSkillSlugFromPath(resolved);
    if (seenSlugs.has(slug)) {
      throw new Error(`本次导入存在重复的 skill slug："${slug}"`);
    }
    seenSlugs.add(slug);

    const parsed = parseSkillMarkdown(raw, slug);
    const normalizedMd = renderSkillMarkdown({
      slug,
      title: parsed.title,
      description: parsed.description,
      content: parsed.body || raw,
      updatedAt: new Date().toISOString(),
    });
    imported.push({
      slug,
      title: parsed.title,
      description: parsed.description,
      markdown: normalizedMd,
      originalPath: resolved,
    });
  }

  return imported;
}

export function buildWikiQueryAgentPrompt(input: {
  question: string;
  project?: string;
  stagingDir: string;
  wikiRoot: string;
  version: number;
}): string {
  return [
    "# Shared LLM Wiki 检索与追溯任务（只读，不要修改任何文件）",
    "",
    `你正在阅读共享 LLM Wiki 的一致只读快照（版本 \`v${input.version}\`，目录：\`${input.stagingDir}\`，主库位置：\`${input.wikiRoot}\`）。`,
    "请严格按照 Karpathy LLM Wiki 的「读目录 → 找卡片/概念页 → 顺着关系链追溯 → 读关联 Skills」方式回答调用方的问题，**严禁修改或删除目录中的任何文件**。",
    "",
    "## 调用方问题",
    input.project ? `- 所属项目上下文：\`${input.project}\`` : "- 所属项目上下文：跨项目通用",
    `- 具体问题：${input.question}`,
    "",
    "## 必须执行的检索步骤",
    "1. **先阅读 `index.md`**，完整浏览现有的跨项目概念综合页（`concepts/`）、技能文档（`skills/`）和各项目经验卡片（`cards/`）。",
    "2. **定位相关概念页与卡片**：挑出与当前问题最相关的 `concepts/*.md` 和 `cards/*.md`，逐个读取原文。",
    "3. **顺着卡片间的关系链追溯（关键！）**：",
    "   - 检查命中卡片里的 `relations`（`extends` / `supersedes` / `contradicts` / `related`）与 `meta/registry.json` 中的反向关系；",
    "   - 如果某张旧卡被新卡 `supersedes`（替代）或 `extends`（延伸），必须把演进后的最新做法和前因后果一起读全；如果存在 `contradicts`（矛盾），如实提醒调用方。",
    "4. **读取引用的 Skills 文档**：读取命中卡片 `skillRefs` 对应的 `skills/<slug>/SKILL.md`，提炼出可直接复用的操作步骤与注意事项。",
    "5. **整理结构化反馈**，清晰输出以下内容：",
    "   - **命中结论**：是否命中（若完全未命中，明确写明「未在共享 LLM Wiki 中找到相关知识，建议检索 GitHub Issue / Google 等互联网资料」）；",
    "   - **历史做法与演进脉络**：列出相关卡片 ID、所属项目、它们之间的关系演进（如哪张替代/延伸了哪张）以及最终推荐做法；",
    "   - **实测效果与归档证据**：引用对应卡片里的效果结论与归档文件路径（`raw/assets/sha256/...`）；",
    "   - **相关 Skills 文档**：列出 `skills/<slug>/SKILL.md` 路径与关键执行要点。",
  ].join("\n");
}

export function buildWikiIngestAgentPrompt(input: {
  project: string;
  authorRole: "worker" | "verifier" | "manual";
  experience: string;
  titleHint?: string;
  targetCardId?: string;
  tags: string[];
  effectAssets: WikiAssetRef[];
  evidenceAssets: WikiAssetRef[];
  importedSkills: Array<{ slug: string; title: string; description: string; originalPath: string }>;
  stagingDir: string;
  wikiRoot: string;
  baseVersion: number;
  nowIso: string;
}): string {
  const suggestedId =
    input.targetCardId?.trim() ||
    `card-${input.nowIso.slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;

  const importedSkillsBlock =
    input.importedSkills.length > 0
      ? [
          "### 已预导入到快照目录的外部 Skill 文档（**必须全部被本次新增/更新的卡片引用**，禁止留下无卡片引用的悬空 skill）",
          "```json",
          JSON.stringify(
            input.importedSkills.map((s) => ({
              slug: s.slug,
              relPath: `skills/${s.slug}/SKILL.md`,
              title: s.title,
              description: s.description,
              originalPath: s.originalPath,
            })),
            null,
            2,
          ),
          "```",
          "",
        ]
      : [];

  return [
    "# Shared LLM Wiki 知识编译与编织任务（Karpathy LLM Wiki Ingest）",
    "",
    `你正在共享 LLM Wiki 的**隔离快照目录** \`${input.stagingDir}\` 中工作（基线版本 \`v${input.baseVersion}\`，主库 \`${input.wikiRoot}\`）。`,
    "你只需要编辑当前快照目录里的 `cards/*.md`、`skills/<slug>/SKILL.md`、`concepts/*.md`；你结束本轮后，后台规则闸门会逐项校验格式、引用、关系合法性与**零悬空节点不变量**，通过后自动原子提交回主库（并发新插入的卡片会自动保留）。",
    "",
    "## 本次待归档的原始经验素材",
    `- 所属项目：\`${input.project}\``,
    `- 贡献角色：\`${input.authorRole}\``,
    input.titleHint ? `- 建议标题：${input.titleHint}` : "",
    input.targetCardId
      ? `- 指定更新的目标卡片 ID：\`${input.targetCardId}\`（请阅读并更新该卡片）`
      : `- 若需新建卡片，建议使用 ID：\`${suggestedId}\`（如果阅读 \`index.md\` 后发现本次经验其实是对某张已有旧卡的直接补充修订，也可以直接更新那张旧卡而不是制造重复卡片）`,
    input.tags.length > 0 ? `- 建议标签：${JSON.stringify(input.tags)}` : "",
    "",
    "### 原始经验正文",
    input.experience.trim(),
    "",
    ...importedSkillsBlock,
    "### 已归档的本机效果文件（必须完整写入卡片 frontmatter 的 `effectAssets` 并在 `## 效果` 引用）",
    "```json",
    JSON.stringify(input.effectAssets, null, 2),
    "```",
    "",
    "### 已归档的本机证据文件（必须完整写入卡片 frontmatter 的 `evidenceAssets` 并在 `## 证据` 引用）",
    "```json",
    JSON.stringify(input.evidenceAssets, null, 2),
    "```",
    "",
    "## 必须执行的编译与建链步骤",
    "1. **先读 `SCHEMA.md` 和 `index.md`**，了解格式硬约束和当前库中已有的所有卡片、概念页与 skills。",
    "2. **处理 `skills/`（严禁悬空 skill）**：",
    "   - 卡片是整个 LLM Wiki 的唯一入口索引：**`skills/` 下的每一个 skill 都必须被至少 1 张存活卡片的 `skillRefs` 引用**；",
    "   - 若上方列出了已预导入的外部 skill 文档，你必须把它们全部关联到本次新增或更新的卡片中（必要时可在快照里润色 `skills/<slug>/SKILL.md` 使其更清晰）；",
    "   - 否则优先复用已有 skill，若无合适 skill 则新建 `skills/<slug>/SKILL.md` 并立刻在卡片 `skillRefs` 中引用它。",
    "3. **编写或更新四段式经验卡片（`cards/<id>.md`）**：",
    "   - 顶部严格使用合法 JSON frontmatter（字段见 `SCHEMA.md`，`id` 与文件名完全一致，`createdAt`/`updatedAt` 可用 `" +
      input.nowIso +
      "`，`version` 为正整数）；",
    "   - 正文必须严格包含 4 个非空二级标题：`## 问题`、`## 解决方案`、`## 效果`、`## 证据`；",
    "   - 将上方提供的 `effectAssets` 和 `evidenceAssets` JSON 原样完整写入 frontmatter 并在正文相应小节列出链接；更新旧卡时不要丢失旧卡原有归档文件引用。",
    "4. **建立卡片间的知识关系（核心！）**：",
    "   - 读取 `index.md` 中相关旧卡片，判断新卡片与旧卡片的关系：`extends`（在旧方案上延伸增强）、`supersedes`（替代过时旧做法）、`contradicts`（与旧结论冲突需标注）、`related`（跨项目或同主题相关参考）；",
    "   - 在新卡片的 `relations`（及 `relatedCards`）写入这些关系，**同时同步更新被关联旧卡片的 `relations`（双向互链或注明被新卡延伸/替代）**；",
    "   - 严禁写入指向不存在卡片 ID 的关系，也不要指向自身。",
    "5. **更新或新建跨项目概念综合页（`concepts/<slug>.md`）**：",
    "   - 如果本次经验属于已有概念页的主题，打开对应 `concepts/<slug>.md` 更新其综合总结与 `cardIds` / `skillRefs`；",
    "   - 如果已出现 2 张及以上同主题卡片（或本次经验提炼出重要跨项目共性主题），新建 `concepts/<slug>.md` 汇总该主题并确保 `cardIds` 非空。",
    "6. 完成后简要总结：创建/更新了哪张卡片、引用或导入/新建了哪些 skill、建立了哪些卡片关系、更新了哪些概念页。",
  ]
    .filter(Boolean)
    .join("\n");
}

export class WikiAgentRunner {
  constructor(
    private readonly getStore: () => SharedWikiStore,
    private readonly getSettings: () => Promise<RsiSettingsValues>,
  ) {}

  async runAgentQuery(
    paseo: ServerPaseoApi,
    input: WikiAgentQueryInput,
  ): Promise<WikiAgentQueryOutput> {
    const store = this.getStore();
    const reg = await store.getRegistrySnapshot();
    const cardCount = Object.keys(reg.cards).length;
    const conceptCount = Object.keys(reg.concepts).length;
    const skillCount = Object.keys(reg.skills).length;

    if (cardCount === 0 && conceptCount === 0 && skillCount === 0) {
      return {
        mode: "empty",
        wikiRoot: store.rootDir,
        version: reg.version,
        answer:
          "当前共享 LLM Wiki 尚为空（0 张卡片、0 个概念页、0 个 skill）。请按角色工作约束转去检索 GitHub Issue / Google 等互联网知识。",
        cardCount: 0,
        conceptCount: 0,
        skillCount: 0,
      };
    }

    const settings = await this.getSettings();
    const provider = await resolveWikiAgentProvider(paseo, settings.organizerProviderOverride);
    const runId = `qry-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;
    const snapshot = await store.createStagingSnapshot(runId, "query");

    let createdWorkspaceId: string | null = null;
    try {
      const workspace = await paseo.workspaces.create({
        title: `wiki-query · ${runId}`,
        source: {
          kind: "directory",
          path: snapshot.stagingDir,
        },
      });
      createdWorkspaceId = workspace.id;

      const agent = await workspace.agents.create({
        title: "wiki-query-agent",
        background: true,
        config: {
          provider,
        },
        labels: {
          rsiRole: "wiki-query",
          rsiWikiRunId: runId,
        },
      });

      const prompt = buildWikiQueryAgentPrompt({
        question: input.question,
        project: input.project,
        stagingDir: snapshot.stagingDir,
        wikiRoot: store.rootDir,
        version: snapshot.baseVersion,
      });

      const result = await agent.run(prompt, { timeoutMs: 240_000 });
      const answer =
        result.lastMessage?.trim() ||
        (result.error ? `Wiki 查询 Agent 执行失败：${result.error}` : "Wiki 查询 Agent 未返回文本内容。");

      if (result.status !== "idle" && !result.lastMessage?.trim()) {
        throw new Error(result.error ?? `Wiki 查询 Agent 未正常完成（status=${result.status}）`);
      }

      await store
        .appendQueryLog(
          input.question,
          `project=${input.project ?? "any"}, snapshotVersion=v${snapshot.baseVersion}, answerLength=${answer.length}`,
        )
        .catch(() => {});

      return {
        mode: "agent",
        wikiRoot: store.rootDir,
        version: snapshot.baseVersion,
        answer,
        cardCount,
        conceptCount,
        skillCount,
      };
    } finally {
      if (createdWorkspaceId) {
        await paseo.workspaces.archive(createdWorkspaceId).catch(() => {});
      }
      await store.cleanupStagingSnapshot(snapshot.stagingDir);
    }
  }

  /**
   * Agent-driven Ingest / Update with strict zero-dangling-node rollback guarantee:
   * 1. Pre-validates externalSkillFiles (if any) and local effectFiles/evidenceFiles.
   * 2. Archives effect/evidence files into `raw/assets/sha256/` and tracks newly copied files.
   * 3. Creates isolated staging snapshot and places imported external skills into staging `skills/<slug>/SKILL.md`.
   * 4. Runs background Ingest Agent; validates via strict rule gate (4 sections, zero dangling skills/assets/concepts,
   *    valid relations, all imported skills & files bound to mutated cards), with up to 2 auto-retries.
   * 5. If anything fails before atomic commit succeeds, rolls back newly archived assets so ZERO dangling files remain.
   */
  async runAgentIngest(
    paseo: ServerPaseoApi,
    input: WikiAgentIngestInput,
  ): Promise<WikiAgentIngestOutput> {
    const store = this.getStore();

    // Validate & read external skill files BEFORE touching the live archive.
    const importedSkills = await loadExternalSkillFiles(input.externalSkillFiles ?? []);

    const { effectAssets, evidenceAssets, newlyCreatedAssetRelPaths } =
      await store.archiveLocalFiles(input.effectFiles, input.evidenceFiles);

    let committed = false;
    let createdWorkspaceId: string | null = null;
    let stagingDirToCleanup: string | null = null;

    try {
      const settings = await this.getSettings();
      const provider = await resolveWikiAgentProvider(paseo, settings.organizerProviderOverride);
      const runId = `ing-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;
      const snapshot = await store.createStagingSnapshot(runId, "ingest");
      stagingDirToCleanup = snapshot.stagingDir;
      const nowIso = new Date().toISOString();

      // Stage any imported external skill files ONLY inside the isolated snapshot directory
      // (they will ONLY reach live `skills/` if the Ingest Agent binds them to a card and passes the rule gate!).
      for (const sk of importedSkills) {
        const destDir = path.join(snapshot.stagingDir, "skills", sk.slug);
        await mkdir(destDir, { recursive: true });
        await atomicWriteFile(path.join(destDir, "SKILL.md"), sk.markdown);
      }

      const workspace = await paseo.workspaces.create({
        title: `wiki-ingest · ${runId}`,
        source: {
          kind: "directory",
          path: snapshot.stagingDir,
        },
      });
      createdWorkspaceId = workspace.id;

      const agent = await workspace.agents.create({
        title: "wiki-ingest-agent",
        background: true,
        config: {
          provider,
        },
        labels: {
          rsiRole: "wiki-ingest",
          rsiWikiRunId: runId,
        },
      });

      const initialPrompt = buildWikiIngestAgentPrompt({
        project: input.project,
        authorRole: input.authorRole,
        experience: input.experience,
        titleHint: input.titleHint,
        targetCardId: input.targetCardId,
        tags: input.tags ?? [],
        effectAssets,
        evidenceAssets,
        importedSkills: importedSkills.map((s) => ({
          slug: s.slug,
          title: s.title,
          description: s.description,
          originalPath: s.originalPath,
        })),
        stagingDir: snapshot.stagingDir,
        wikiRoot: store.rootDir,
        baseVersion: snapshot.baseVersion,
        nowIso,
      });

      let turnResult = await agent.run(initialPrompt, { timeoutMs: 300_000 });
      if (turnResult.status !== "idle") {
        throw new Error(
          turnResult.error ?? `Wiki 写入 Agent 执行失败（status=${turnResult.status}）`,
        );
      }

      const maxValidationRetries = 2;
      let commitResult: StagingCommitResult | null = null;
      let lastValidationError: Error | null = null;

      for (let attempt = 0; attempt <= maxValidationRetries; attempt++) {
        try {
          commitResult = await store.commitStagingSnapshot(snapshot, {
            logAction: "ingest",
            logTitle: input.titleHint?.trim() || `${input.project} (${input.authorRole})`,
            resetOrganizeCounter: false,
            requireCardMutation: true,
            requiredEffectAssetRelPaths: effectAssets.map((a) => a.archivedRelPath),
            requiredEvidenceAssetRelPaths: evidenceAssets.map((a) => a.archivedRelPath),
            requiredSkillSlugs: importedSkills.map((s) => s.slug),
          });
          committed = true;
          break;
        } catch (error) {
          lastValidationError = error instanceof Error ? error : new Error(String(error));
          if (attempt >= maxValidationRetries) {
            throw lastValidationError;
          }
          turnResult = await agent.run(
            [
              "后台规则格式闸门校验未通过，未能提交到共享 Wiki。请严格根据下方错误立即修正当前快照目录里的文件（不要改动归档路径），修正完成后简短回复即可：",
              "",
              `错误信息：${lastValidationError.message}`,
              "",
              "请核对 `SCHEMA.md`：",
              "1. 每张卡片必须有合法 JSON frontmatter（`id` 与文件名一致）以及非空的 `## 问题`、`## 解决方案`、`## 效果`、`## 证据` 四部分；",
              "2. 所有 `skillRefs` 必须在 `skills/<slug>/SKILL.md` 存在，且 `skills/` 下的每个 skill 都必须被至少 1 张存活卡片引用（严禁悬空 skill）；",
              "3. 本次传入的 `effectAssets`、`evidenceAssets` 与所有外部导入的 skills 必须全部被新增/修改的卡片引用，且不得丢失旧卡原有归档文件；",
              "4. `relations` 中的 `targetId` 必须指向真实存在的其他卡片，所有 `concepts/*.md` 必须至少关联 1 张卡片。",
            ].join("\n"),
            { timeoutMs: 180_000 },
          );
          if (turnResult.status !== "idle") {
            throw new Error(
              `规则校验修正重试失败：${turnResult.error ?? turnResult.status}（原错误：${lastValidationError.message}）`,
            );
          }
        }
      }

      if (!commitResult) {
        throw lastValidationError ?? new Error("Wiki 写入提交失败。");
      }

      return {
        wikiRoot: store.rootDir,
        commit: commitResult,
        archivedEffectAssets: effectAssets,
        archivedEvidenceAssets: evidenceAssets,
        importedSkillSlugs: importedSkills.map((s) => s.slug),
        agentSummary: turnResult.lastMessage?.trim() || commitResult.summary,
      };
    } finally {
      if (createdWorkspaceId) {
        await paseo.workspaces.archive(createdWorkspaceId).catch(() => {});
      }
      if (stagingDirToCleanup) {
        await store.cleanupStagingSnapshot(stagingDirToCleanup);
      }
      // Critical anti-dangling guarantee: if commit did NOT succeed, remove any newly copied raw assets!
      if (!committed && newlyCreatedAssetRelPaths.length > 0) {
        await store.rollbackUnreferencedAssets(newlyCreatedAssetRelPaths).catch(() => {});
      }
    }
  }
}
