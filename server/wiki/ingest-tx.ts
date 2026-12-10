import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { WikiAssetRef } from "../../shared/types.js";
import { atomicWriteFile, atomicWriteJson, expandHomePath } from "./lock.js";
import {
  normalizeSlug,
  parseSkillMarkdown,
  renderSkillMarkdown,
  type LocalFileInput,
} from "./schema.js";
import { SharedWikiStore, type StagingCommitResult, type StagingSnapshot } from "./store.js";

export interface ExternalSkillFileInput {
  path: string;
  slug?: string;
}

export interface BeginIngestInput {
  project: string;
  authorRole: "worker" | "verifier" | "manual";
  titleHint?: string;
  targetCardId?: string;
  effectFiles: LocalFileInput[];
  evidenceFiles: LocalFileInput[];
  externalSkillFiles?: ExternalSkillFileInput[];
}

interface PersistedIngestTransaction {
  txId: string;
  createdAt: string;
  project: string;
  authorRole: "worker" | "verifier" | "manual";
  titleHint?: string;
  targetCardId?: string;
  snapshot: StagingSnapshot;
  stagedAssetsDir: string;
  effectAssets: WikiAssetRef[];
  evidenceAssets: WikiAssetRef[];
  importedSkillSlugs: string[];
}

export interface BeginIngestResult {
  txId: string;
  wikiRoot: string;
  baseVersion: number;
  stagingDir: string;
  schemaPath: string;
  indexPath: string;
  suggestedCardId: string;
  effectAssets: WikiAssetRef[];
  evidenceAssets: WikiAssetRef[];
  importedSkills: Array<{
    slug: string;
    relPath: string;
    title: string;
    description: string;
    originalPath: string;
  }>;
  instructions: string;
}

export interface CommitIngestResult {
  txId: string;
  wikiRoot: string;
  commit: StagingCommitResult;
}

const TX_META_FILENAME = ".tx-meta.json";
const STALE_TX_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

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
): Promise<
  Array<{
    slug: string;
    title: string;
    description: string;
    markdown: string;
    originalPath: string;
  }>
> {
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

/**
 * Manages lightweight, sub-100ms ingest transactions for project-side subagents.
 *
 * Key design properties:
 * 1. NEVER creates a Paseo workspace or hidden background agent — so Paseo's workspace list stays 100% clean.
 * 2. NEVER blocks MCP for >100ms — eliminating the 60s MCP timeout completely.
 * 3. Stages all local files & external skills ONLY inside `<wikiRoot>/.runs/<txId>/` until `commit` passes
 *    every rule gate (4-section schema, valid relations, zero dangling skills/assets/concepts).
 */
export class WikiIngestTxManager {
  constructor(private readonly getStore: () => SharedWikiStore) {}

  private txDir(txId: string): string {
    const safeId = normalizeSlug(txId);
    return path.join(this.getStore().runsDir, safeId);
  }

  private txMetaPath(txId: string): string {
    return path.join(this.txDir(txId), TX_META_FILENAME);
  }

  async cleanupStaleTransactions(maxAgeMs = STALE_TX_MAX_AGE_MS): Promise<string[]> {
    const store = this.getStore();
    const removed: string[] = [];
    let entries;
    try {
      entries = await readdir(store.runsDir, { withFileTypes: true });
    } catch {
      return removed;
    }
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("ing-")) continue;
      const dir = path.join(store.runsDir, entry.name);
      try {
        const metaRaw = await readFile(path.join(dir, TX_META_FILENAME), "utf8");
        const meta = JSON.parse(metaRaw) as Partial<PersistedIngestTransaction>;
        const createdMs = Date.parse(meta.createdAt ?? "");
        if (Number.isFinite(createdMs) && now - createdMs > maxAgeMs) {
          await rm(dir, { recursive: true, force: true });
          removed.push(entry.name);
        }
      } catch {
        // Check directory mtime fallback
        try {
          const info = await stat(dir);
          if (now - info.mtimeMs > maxAgeMs) {
            await rm(dir, { recursive: true, force: true });
            removed.push(entry.name);
          }
        } catch {
          // Ignore
        }
      }
    }
    return removed;
  }

  async beginIngest(input: BeginIngestInput): Promise<BeginIngestResult> {
    const store = this.getStore();
    await this.cleanupStaleTransactions().catch(() => {});

    // 1. Validate external skill files first before creating snapshot.
    const importedSkills = await loadExternalSkillFiles(input.externalSkillFiles ?? []);

    const nowIso = new Date().toISOString();
    const txId = `ing-${nowIso.slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
    const snapshot = await store.createStagingSnapshot(txId, "ingest");

    try {
      // 2. Stage local effect/evidence files ONLY inside `<stagingDir>/staged-assets/` (live wiki untouched!).
      const { stagedAssetsDir, effectAssets, evidenceAssets } =
        await store.stageLocalFilesIntoDir(
          snapshot.stagingDir,
          input.effectFiles,
          input.evidenceFiles,
        );

      // 3. Stage imported external skills ONLY inside `<stagingDir>/skills/<slug>/SKILL.md`.
      for (const sk of importedSkills) {
        const destDir = path.join(snapshot.stagingDir, "skills", sk.slug);
        await mkdir(destDir, { recursive: true });
        await atomicWriteFile(path.join(destDir, "SKILL.md"), sk.markdown);
      }

      const persisted: PersistedIngestTransaction = {
        txId,
        createdAt: nowIso,
        project: input.project.trim(),
        authorRole: input.authorRole,
        titleHint: input.titleHint?.trim() || undefined,
        targetCardId: input.targetCardId?.trim() || undefined,
        snapshot,
        stagedAssetsDir,
        effectAssets,
        evidenceAssets,
        importedSkillSlugs: importedSkills.map((s) => s.slug),
      };
      await atomicWriteJson(this.txMetaPath(txId), persisted);

      const suggestedCardId =
        persisted.targetCardId ||
        `card-${nowIso.slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 6)}`;

      const instructions = [
        `隔离事务目录已就绪：\`${snapshot.stagingDir}\`（txId: \`${txId}\`，主库当前不受影响）。`,
        "请按以下步骤在隔离目录中编译知识并调用 `wiki_commit_ingest` 提交：",
        "1. 阅读 `SCHEMA.md` 与 `index.md`，了解格式硬规则与已有卡片、概念页、skills。",
        `2. 在 \`${path.join(snapshot.stagingDir, "cards")}\` 新建卡片（建议 ID \`${suggestedCardId}\`）或更新已有卡片，严格包含合法 JSON frontmatter 与四段式正文（\`## 问题\` / \`## 解决方案\` / \`## 效果\` / \`## 证据\`），并把返回的 \`effectAssets\` 与 \`evidenceAssets\` 原样写入 frontmatter 与正文。`,
        "3. 检查 `skills/`：优先复用已有 skill；如无合适 skill 则新建 `skills/<slug>/SKILL.md`；如传入了外部 skill，必须全部绑定到本次卡片的 `skillRefs`（严禁悬空 skill）。",
        "4. 建立卡片间的关系（`relations`: `extends` / `supersedes` / `contradicts` / `related`），并同步更新相关旧卡片及跨项目概念综合页 `concepts/<slug>.md`（概念页 `cardIds` 不可为空）。",
        `5. 编辑完成后调用 \`wiki_commit_ingest({ txId: "${txId}" })\`；若规则闸门报错，按报错直接修正隔离目录里的文件后再次调用 \`wiki_commit_ingest\` 即可；如放弃则调用 \`wiki_abort_ingest({ txId: "${txId}" })\`。`,
      ].join("\n");

      return {
        txId,
        wikiRoot: store.rootDir,
        baseVersion: snapshot.baseVersion,
        stagingDir: snapshot.stagingDir,
        schemaPath: path.join(snapshot.stagingDir, "SCHEMA.md"),
        indexPath: path.join(snapshot.stagingDir, "index.md"),
        suggestedCardId,
        effectAssets,
        evidenceAssets,
        importedSkills: importedSkills.map((s) => ({
          slug: s.slug,
          relPath: `skills/${s.slug}/SKILL.md`,
          title: s.title,
          description: s.description,
          originalPath: s.originalPath,
        })),
        instructions,
      };
    } catch (error) {
      await store.cleanupStagingSnapshot(snapshot.stagingDir);
      throw error;
    }
  }

  async commitIngest(txId: string, logTitleOverride?: string): Promise<CommitIngestResult> {
    const store = this.getStore();
    const metaPath = this.txMetaPath(txId);
    let tx: PersistedIngestTransaction;
    try {
      const raw = await readFile(metaPath, "utf8");
      tx = JSON.parse(raw) as PersistedIngestTransaction;
    } catch {
      throw new Error(
        `未找到写入事务 "${txId}"（可能已提交、已取消或已过期）。请先调用 wiki_begin_ingest 开启新事务。`,
      );
    }

    const commit = await store.commitStagingSnapshot(tx.snapshot, {
      logAction: "ingest",
      logTitle:
        logTitleOverride?.trim() ||
        tx.titleHint ||
        `${tx.project} (${tx.authorRole})`,
      resetOrganizeCounter: false,
      stagedAssetsDir: tx.stagedAssetsDir,
      requireCardMutation: true,
      requiredEffectAssetRelPaths: tx.effectAssets.map((a) => a.archivedRelPath),
      requiredEvidenceAssetRelPaths: tx.evidenceAssets.map((a) => a.archivedRelPath),
      requiredSkillSlugs: tx.importedSkillSlugs,
    });

    // Only clean up staging directory AFTER commit succeeds; on validation failure keep it
    // so the subagent can fix the exact error in place and call wiki_commit_ingest again!
    await store.cleanupStagingSnapshot(tx.snapshot.stagingDir);

    return {
      txId: tx.txId,
      wikiRoot: store.rootDir,
      commit,
    };
  }

  async abortIngest(txId: string): Promise<{ aborted: boolean; txId: string }> {
    const dir = this.txDir(txId);
    await rm(dir, { recursive: true, force: true });
    return { aborted: true, txId };
  }
}
