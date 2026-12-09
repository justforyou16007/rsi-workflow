import { createHash, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { WikiAssetRef, WikiCardMeta, WikiSkillMeta } from "../../shared/types.js";
import { atomicWriteFile, atomicWriteJson, expandHomePath, withAtomicLock } from "./lock.js";
import {
  buildCardSummary,
  collectAssetHashes,
  InsertCardInputSchema,
  normalizeSlug,
  parseAndValidateCardMarkdown,
  parseSkillMarkdown,
  renderCardMarkdown,
  renderSkillMarkdown,
  safeAssetFilename,
  type InsertCardInput,
  type LocalFileInput,
  type NewSkillInput,
} from "./schema.js";

export interface WikiRegistry {
  schemaVersion: 1;
  version: number;
  updatedAt: string;
  cardsSinceLastOrganize: number;
  lastOrganizedAt: string | null;
  cards: Record<string, WikiCardMeta>;
  skills: Record<string, WikiSkillMeta>;
  assetHashToCards: Record<string, string[]>;
  skillToCards: Record<string, string[]>;
}

export interface MergeCandidateGroup {
  reason: "shared-asset" | "shared-skill";
  key: string;
  cardIds: string[];
}

export interface OrganizeSnapshot {
  runId: string;
  baseVersion: number;
  stagingDir: string;
  snapshotCardVersions: Record<string, number>;
  snapshotSkillUpdatedAt: Record<string, string>;
  mergeCandidates: MergeCandidateGroup[];
}

export interface OrganizeCommitResult {
  committed: boolean;
  newVersion: number;
  mergedOrUpdatedCards: string[];
  removedCards: string[];
  preservedConcurrentCards: string[];
  conflicts: Array<{ cardId: string; reason: string }>;
  updatedSkills: string[];
  summary: string;
}

export interface WikiQueryOptions {
  query?: string;
  project?: string;
  skill?: string;
  tag?: string;
  limit?: number;
}

export interface WikiQueryResult {
  version: number;
  cards: WikiCardMeta[];
  skills: WikiSkillMeta[];
  totalCards: number;
  totalSkills: number;
}

const DEFAULT_REGISTRY = (): WikiRegistry => ({
  schemaVersion: 1,
  version: 0,
  updatedAt: new Date().toISOString(),
  cardsSinceLastOrganize: 0,
  lastOrganizedAt: null,
  cards: {},
  skills: {},
  assetHashToCards: {},
  skillToCards: {},
});

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error(`Referenced path is not a regular file: ${filePath}`);
  }
  const content = await readFile(filePath);
  const sha256 = createHash("sha256").update(content).digest("hex");
  return { sha256, sizeBytes: info.size };
}

function rebuildReverseMaps(registry: WikiRegistry): void {
  const assetMap: Record<string, string[]> = {};
  const skillMap: Record<string, string[]> = {};
  for (const card of Object.values(registry.cards)) {
    for (const hash of collectAssetHashes(card)) {
      if (!assetMap[hash]) assetMap[hash] = [];
      if (!assetMap[hash].includes(card.id)) assetMap[hash].push(card.id);
    }
    for (const skill of card.skillRefs) {
      if (!skillMap[skill]) skillMap[skill] = [];
      if (!skillMap[skill].includes(card.id)) skillMap[skill].push(card.id);
    }
  }
  for (const list of Object.values(assetMap)) list.sort();
  for (const list of Object.values(skillMap)) list.sort();
  registry.assetHashToCards = assetMap;
  registry.skillToCards = skillMap;
}

export function computeMergeCandidates(registry: WikiRegistry): MergeCandidateGroup[] {
  const groups: MergeCandidateGroup[] = [];
  for (const [hash, cardIds] of Object.entries(registry.assetHashToCards)) {
    if (cardIds.length >= 2) {
      groups.push({ reason: "shared-asset", key: hash, cardIds: [...cardIds] });
    }
  }
  for (const [skill, cardIds] of Object.entries(registry.skillToCards)) {
    if (cardIds.length >= 2) {
      groups.push({ reason: "shared-skill", key: skill, cardIds: [...cardIds] });
    }
  }
  return groups;
}

export function renderIndexMarkdown(registry: WikiRegistry): string {
  const cards = Object.values(registry.cards).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const skills = Object.values(registry.skills).sort((a, b) => a.slug.localeCompare(b.slug));
  const mergeCandidates = computeMergeCandidates(registry);

  const byProject = new Map<string, WikiCardMeta[]>();
  for (const card of cards) {
    const list = byProject.get(card.project) ?? [];
    list.push(card);
    byProject.set(card.project, list);
  }

  const lines: string[] = [
    "# Shared LLM Wiki Index",
    "",
    `- Version: \`v${registry.version}\``,
    `- Updated: ${registry.updatedAt}`,
    `- Cards: ${cards.length}`,
    `- Skills: ${skills.length}`,
    `- Archived Assets (unique hashes): ${Object.keys(registry.assetHashToCards).length}`,
    `- Cards Since Last Organize: ${registry.cardsSinceLastOrganize}`,
    `- Last Organized: ${registry.lastOrganizedAt ?? "never"}`,
    `- Merge Candidate Groups (shared asset/skill): ${mergeCandidates.length}`,
    "",
    "## Skills (`skills/<slug>/SKILL.md`)",
    "",
  ];

  if (skills.length === 0) {
    lines.push("_暂无 skill 文档。_", "");
  } else {
    for (const skill of skills) {
      const refCount = registry.skillToCards[skill.slug]?.length ?? 0;
      lines.push(
        `- [${skill.slug}](./${skill.relPath}) — **${skill.title}**: ${skill.description} (referenced by ${refCount} card${refCount === 1 ? "" : "s"})`,
      );
    }
    lines.push("");
  }

  lines.push("## Cards by Project", "");
  if (cards.length === 0) {
    lines.push("_暂无知识卡片。_", "");
  } else {
    for (const [project, projectCards] of [...byProject.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      lines.push(`### ${project} (${projectCards.length})`, "");
      for (const card of projectCards) {
        const skillTags = card.skillRefs.map((s) => `\`skill:${s}\``).join(", ");
        lines.push(
          `- [${card.id}](./cards/${card.id}.md) **${card.title}** (${card.authorRole}) — ${card.summary} | Skills: ${skillTags}`,
        );
      }
      lines.push("");
    }
  }

  return `${lines.join("\n")}\n`;
}

export class SharedWikiStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = expandHomePath(rootDir);
  }

  get cardsDir(): string {
    return path.join(this.rootDir, "cards");
  }

  get skillsDir(): string {
    return path.join(this.rootDir, "skills");
  }

  get assetsDir(): string {
    return path.join(this.rootDir, "assets", "sha256");
  }

  get metaDir(): string {
    return path.join(this.rootDir, "meta");
  }

  get registryPath(): string {
    return path.join(this.metaDir, "registry.json");
  }

  get indexPath(): string {
    return path.join(this.rootDir, "index.md");
  }

  get logPath(): string {
    return path.join(this.rootDir, "log.md");
  }

  get organizeRunsDir(): string {
    return path.join(this.rootDir, ".organize-runs");
  }

  private async ensureStructureUnlocked(): Promise<WikiRegistry> {
    await mkdir(this.cardsDir, { recursive: true });
    await mkdir(this.skillsDir, { recursive: true });
    await mkdir(this.assetsDir, { recursive: true });
    await mkdir(this.metaDir, { recursive: true });
    await mkdir(this.organizeRunsDir, { recursive: true });

    if (await pathExists(this.registryPath)) {
      const raw = await readFile(this.registryPath, "utf8");
      const parsed = JSON.parse(raw) as WikiRegistry;
      rebuildReverseMaps(parsed);
      return parsed;
    }

    const initial = DEFAULT_REGISTRY();
    await atomicWriteJson(this.registryPath, initial);
    await atomicWriteFile(this.indexPath, renderIndexMarkdown(initial));
    if (!(await pathExists(this.logPath))) {
      await atomicWriteFile(
        this.logPath,
        `# Shared LLM Wiki Log\n\n- [${initial.updatedAt}] INIT shared wiki at \`${this.rootDir}\`\n`,
      );
    }
    return initial;
  }

  private async appendLogUnlocked(entry: string): Promise<void> {
    const existing = (await pathExists(this.logPath))
      ? await readFile(this.logPath, "utf8")
      : "# Shared LLM Wiki Log\n\n";
    const line = `- [${new Date().toISOString()}] ${entry}\n`;
    await atomicWriteFile(this.logPath, existing.endsWith("\n") ? `${existing}${line}` : `${existing}\n${line}`);
  }

  async init(): Promise<WikiRegistry> {
    return withAtomicLock(this.rootDir, async () => {
      return this.ensureStructureUnlocked();
    });
  }

  async getRegistrySnapshot(): Promise<WikiRegistry> {
    return withAtomicLock(this.rootDir, async () => {
      return this.ensureStructureUnlocked();
    });
  }

  async listIndex(): Promise<{
    registry: WikiRegistry;
    indexMarkdown: string;
    mergeCandidates: MergeCandidateGroup[];
  }> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const indexMarkdown = (await pathExists(this.indexPath))
        ? await readFile(this.indexPath, "utf8")
        : renderIndexMarkdown(registry);
      return {
        registry,
        indexMarkdown,
        mergeCandidates: computeMergeCandidates(registry),
      };
    });
  }

  async query(options: WikiQueryOptions = {}): Promise<WikiQueryResult> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
      const q = (options.query ?? "").trim().toLowerCase();
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      const projectFilter = options.project?.trim().toLowerCase();
      const skillFilter = options.skill ? normalizeSlug(options.skill) : undefined;
      const tagFilter = options.tag?.trim().toLowerCase();

      const scoredCards: Array<{ score: number; card: WikiCardMeta }> = [];
      for (const card of Object.values(registry.cards)) {
        if (projectFilter && card.project.toLowerCase() !== projectFilter) continue;
        if (skillFilter && !card.skillRefs.includes(skillFilter)) continue;
        if (tagFilter && !card.tags.some((t) => t.toLowerCase() === tagFilter)) continue;

        if (tokens.length === 0) {
          scoredCards.push({ score: 1, card });
          continue;
        }

        const haystack = [
          card.id,
          card.title,
          card.project,
          card.summary,
          ...card.tags,
          ...card.skillRefs,
          ...card.effectAssets.map((a) => `${a.fileName} ${a.description}`),
          ...card.evidenceAssets.map((a) => `${a.fileName} ${a.description}`),
        ]
          .join(" ")
          .toLowerCase();

        // Also include full card body if token wasn't matched in metadata alone.
        let score = 0;
        let missed = false;
        for (const token of tokens) {
          if (card.title.toLowerCase().includes(token)) score += 5;
          else if (card.skillRefs.some((s) => s.includes(token))) score += 4;
          else if (haystack.includes(token)) score += 2;
          else missed = true;
        }
        if (missed) {
          const cardPath = path.join(this.cardsDir, `${card.id}.md`);
          if (await pathExists(cardPath)) {
            const body = (await readFile(cardPath, "utf8")).toLowerCase();
            if (tokens.every((t) => body.includes(t))) {
              score += 1;
            } else {
              continue;
            }
          } else {
            continue;
          }
        }
        scoredCards.push({ score, card });
      }

      scoredCards.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.card.updatedAt.localeCompare(a.card.updatedAt);
      });

      const matchingSkills = Object.values(registry.skills)
        .filter((skill) => {
          if (skillFilter && skill.slug !== skillFilter) return false;
          if (tokens.length === 0) return true;
          const hay = `${skill.slug} ${skill.title} ${skill.description}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        })
        .sort((a, b) => a.slug.localeCompare(b.slug));

      return {
        version: registry.version,
        cards: scoredCards.slice(0, limit).map((item) => item.card),
        skills: matchingSkills,
        totalCards: Object.keys(registry.cards).length,
        totalSkills: Object.keys(registry.skills).length,
      };
    });
  }

  async getCard(
    cardId: string,
    includeSkills = true,
  ): Promise<{
    meta: WikiCardMeta;
    markdown: string;
    skills: Array<{ slug: string; title: string; relPath: string; markdown: string }>;
  }> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const meta = registry.cards[cardId];
      if (!meta) {
        throw new Error(`Wiki card "${cardId}" not found.`);
      }
      const cardPath = path.join(this.cardsDir, `${cardId}.md`);
      const markdown = await readFile(cardPath, "utf8");
      const skills: Array<{ slug: string; title: string; relPath: string; markdown: string }> = [];
      if (includeSkills) {
        for (const slug of meta.skillRefs) {
          const skillMeta = registry.skills[slug];
          const skillPath = path.join(this.skillsDir, slug, "SKILL.md");
          if (await pathExists(skillPath)) {
            skills.push({
              slug,
              title: skillMeta?.title ?? slug,
              relPath: `skills/${slug}/SKILL.md`,
              markdown: await readFile(skillPath, "utf8"),
            });
          }
        }
      }
      return { meta, markdown, skills };
    });
  }

  async getSkill(slugInput: string): Promise<{ meta: WikiSkillMeta; markdown: string }> {
    const slug = normalizeSlug(slugInput);
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const skillPath = path.join(this.skillsDir, slug, "SKILL.md");
      if (!(await pathExists(skillPath))) {
        throw new Error(`Wiki skill "${slug}" not found at skills/${slug}/SKILL.md.`);
      }
      const markdown = await readFile(skillPath, "utf8");
      const meta = registry.skills[slug] ?? {
        slug,
        title: slug,
        description: "Skill documentation",
        relPath: `skills/${slug}/SKILL.md`,
        updatedAt: new Date().toISOString(),
      };
      return { meta, markdown };
    });
  }

  async listSkills(): Promise<WikiSkillMeta[]> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      return Object.values(registry.skills).sort((a, b) => a.slug.localeCompare(b.slug));
    });
  }

  async createOrUpdateSkill(input: NewSkillInput): Promise<WikiSkillMeta> {
    const slug = normalizeSlug(input.slug);
    if (!input.title.trim() || !input.description.trim() || !input.content.trim()) {
      throw new Error("Skill title, description, and content must all be non-empty.");
    }
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const now = new Date().toISOString();
      const relPath = `skills/${slug}/SKILL.md`;
      const absPath = path.join(this.rootDir, relPath);
      const md = renderSkillMarkdown({
        slug,
        title: input.title.trim(),
        description: input.description.trim(),
        content: input.content.trim(),
        updatedAt: now,
      });
      await atomicWriteFile(absPath, md);
      const meta: WikiSkillMeta = {
        slug,
        title: input.title.trim(),
        description: input.description.trim(),
        relPath,
        updatedAt: now,
      };
      registry.skills[slug] = meta;
      registry.version += 1;
      registry.updatedAt = now;
      rebuildReverseMaps(registry);
      await atomicWriteJson(this.registryPath, registry);
      await atomicWriteFile(this.indexPath, renderIndexMarkdown(registry));
      await this.appendLogUnlocked(`UPSERT_SKILL \`${slug}\` (${meta.title})`);
      return meta;
    });
  }

  private async archiveFilesUnlocked(
    files: LocalFileInput[],
    createdAssetsForRollback: string[],
  ): Promise<WikiAssetRef[]> {
    const refs: WikiAssetRef[] = [];
    for (const file of files) {
      const resolved = expandHomePath(file.path);
      if (!(await pathExists(resolved))) {
        throw new Error(
          `Referenced local file does not exist or is unreadable: ${resolved} (description: ${file.description})`,
        );
      }
      const { sha256, sizeBytes } = await hashFileSha256(resolved);
      const fileName = safeAssetFilename(resolved);
      const archivedFileName = `${sha256.slice(0, 16)}-${fileName}`;
      const archivedRelPath = path.posix.join("assets", "sha256", archivedFileName);
      const archivedAbsPath = path.join(this.assetsDir, archivedFileName);

      if (!(await pathExists(archivedAbsPath))) {
        const tempTarget = `${archivedAbsPath}.tmp-${process.pid}-${randomUUID()}`;
        await copyFile(resolved, tempTarget);
        try {
          // Use atomicWriteFile-style rename so partial copies are never visible.
          const { rename } = await import("node:fs/promises");
          await rename(tempTarget, archivedAbsPath);
          createdAssetsForRollback.push(archivedAbsPath);
        } catch (error) {
          await rm(tempTarget, { force: true }).catch(() => {});
          throw error;
        }
      }

      refs.push({
        originalPath: resolved,
        archivedRelPath,
        sha256,
        description: file.description.trim(),
        fileName,
        sizeBytes,
      });
    }
    return refs;
  }

  /**
   * Atomically validates and inserts a 4-section wiki card:
   * 1. Validates problem, solution + skillRefs, effect + local files, evidence + local files.
   * 2. Creates any missing skills supplied in `newSkills` inside the same exclusive lock.
   * 3. Archives all referenced local files into `assets/sha256/` with rollback on failure.
   * 4. Atomically commits card markdown, registry.json, index.md, and log.md.
   */
  async insertCard(rawInput: InsertCardInput): Promise<{
    card: WikiCardMeta;
    createdSkills: WikiSkillMeta[];
    cardsSinceLastOrganize: number;
    lastOrganizedAt: string | null;
  }> {
    const input = InsertCardInputSchema.parse(rawInput);
    const normalizedSkillRefs = [...new Set(input.skillRefs.map(normalizeSlug))];
    const newSkillMap = new Map<string, NewSkillInput>();
    for (const s of input.newSkills) {
      const slug = normalizeSlug(s.slug);
      newSkillMap.set(slug, { ...s, slug });
    }

    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const now = new Date().toISOString();

      // Pre-validate skill existence before mutating anything on disk.
      const missingSkills: string[] = [];
      for (const slug of normalizedSkillRefs) {
        const existsInRepo =
          Boolean(registry.skills[slug]) &&
          (await pathExists(path.join(this.skillsDir, slug, "SKILL.md")));
        if (!existsInRepo && !newSkillMap.has(slug)) {
          missingSkills.push(slug);
        }
      }
      if (missingSkills.length > 0) {
        throw new Error(
          `Missing referenced skill(s): ${missingSkills.join(", ")}. Either reference an existing skill under wiki/skills/ or pass their definitions in newSkills so they can be generated atomically.`,
        );
      }

      // Pre-validate all local files exist before writing anything.
      for (const f of [...input.effectFiles, ...input.evidenceFiles]) {
        const resolved = expandHomePath(f.path);
        if (!(await pathExists(resolved))) {
          throw new Error(`Referenced local file does not exist: ${resolved}`);
        }
        const info = await stat(resolved);
        if (!info.isFile()) {
          throw new Error(`Referenced local path is not a regular file: ${resolved}`);
        }
      }

      const createdAssetsForRollback: string[] = [];
      const createdSkillFilesForRollback: string[] = [];

      try {
        const effectAssets = await this.archiveFilesUnlocked(
          input.effectFiles,
          createdAssetsForRollback,
        );
        const evidenceAssets = await this.archiveFilesUnlocked(
          input.evidenceFiles,
          createdAssetsForRollback,
        );

        const createdSkills: WikiSkillMeta[] = [];
        for (const [slug, skillInput] of newSkillMap.entries()) {
          const relPath = `skills/${slug}/SKILL.md`;
          const absPath = path.join(this.rootDir, relPath);
          const existedBefore = await pathExists(absPath);
          const skillMd = renderSkillMarkdown({
            slug,
            title: skillInput.title.trim(),
            description: skillInput.description.trim(),
            content: skillInput.content.trim(),
            updatedAt: now,
          });
          await atomicWriteFile(absPath, skillMd);
          if (!existedBefore) {
            createdSkillFilesForRollback.push(absPath);
          }
          const skillMeta: WikiSkillMeta = {
            slug,
            title: skillInput.title.trim(),
            description: skillInput.description.trim(),
            relPath,
            updatedAt: now,
          };
          registry.skills[slug] = skillMeta;
          createdSkills.push(skillMeta);
        }

        const datePrefix = now.slice(0, 10).replace(/-/g, "");
        const cardId = input.id
          ? normalizeSlug(input.id)
          : `card-${datePrefix}-${randomUUID().slice(0, 8)}`;

        const existingCard = registry.cards[cardId];
        const cardMeta: WikiCardMeta = {
          id: cardId,
          title: input.title.trim(),
          project: input.project.trim(),
          authorRole: input.authorRole,
          tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
          skillRefs: normalizedSkillRefs,
          effectAssets,
          evidenceAssets,
          relatedCards: [...new Set(input.relatedCards.map((c) => c.trim()).filter(Boolean))],
          mergedFrom: [...new Set(input.mergedFrom.map((c) => c.trim()).filter(Boolean))],
          summary: buildCardSummary(input.problem, input.effect),
          createdAt: existingCard?.createdAt ?? now,
          updatedAt: now,
          version: (existingCard?.version ?? 0) + 1,
        };

        const cardMarkdown = renderCardMarkdown({
          meta: cardMeta,
          problem: input.problem,
          solution: input.solution,
          effect: input.effect,
          evidence: input.evidence,
        });

        // Self-check generated markdown against strict parser before committing.
        parseAndValidateCardMarkdown(cardMarkdown, cardId);

        const cardPath = path.join(this.cardsDir, `${cardId}.md`);
        await atomicWriteFile(cardPath, cardMarkdown);

        registry.cards[cardId] = cardMeta;
        registry.version += 1;
        registry.updatedAt = now;
        registry.cardsSinceLastOrganize += 1;
        rebuildReverseMaps(registry);

        await atomicWriteJson(this.registryPath, registry);
        await atomicWriteFile(this.indexPath, renderIndexMarkdown(registry));
        await this.appendLogUnlocked(
          `INSERT_CARD \`${cardId}\` [project=${cardMeta.project}, role=${cardMeta.authorRole}, skills=${cardMeta.skillRefs.join(",")}, assets=${collectAssetHashes(cardMeta).length}] "${cardMeta.title}"`,
        );

        return {
          card: cardMeta,
          createdSkills,
          cardsSinceLastOrganize: registry.cardsSinceLastOrganize,
          lastOrganizedAt: registry.lastOrganizedAt,
        };
      } catch (error) {
        // Roll back newly created assets and skill files so a failed insert leaves zero trace.
        for (const file of createdAssetsForRollback) {
          await rm(file, { force: true }).catch(() => {});
        }
        for (const file of createdSkillFilesForRollback) {
          await rm(file, { force: true }).catch(() => {});
        }
        throw error;
      }
    });
  }

  /**
   * Phase 1 of atomic organize: under a brief exclusive lock, snapshots the current
   * cards, skills, index.md, registry.json, and pre-computed merge candidates into
   * `.organize-runs/<runId>/` so the organizer Paseo workspace can run unlocked.
   */
  async createOrganizeSnapshot(runId: string): Promise<OrganizeSnapshot> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const stagingDir = path.join(this.organizeRunsDir, runId);
      const stagingCardsDir = path.join(stagingDir, "cards");
      const stagingSkillsDir = path.join(stagingDir, "skills");
      const stagingMetaDir = path.join(stagingDir, "meta");

      await rm(stagingDir, { recursive: true, force: true });
      await mkdir(stagingCardsDir, { recursive: true });
      await mkdir(stagingSkillsDir, { recursive: true });
      await mkdir(stagingMetaDir, { recursive: true });

      const snapshotCardVersions: Record<string, number> = {};
      for (const card of Object.values(registry.cards)) {
        const src = path.join(this.cardsDir, `${card.id}.md`);
        if (await pathExists(src)) {
          await copyFile(src, path.join(stagingCardsDir, `${card.id}.md`));
          snapshotCardVersions[card.id] = card.version;
        }
      }

      const snapshotSkillUpdatedAt: Record<string, string> = {};
      for (const skill of Object.values(registry.skills)) {
        const src = path.join(this.skillsDir, skill.slug, "SKILL.md");
        if (await pathExists(src)) {
          const destDir = path.join(stagingSkillsDir, skill.slug);
          await mkdir(destDir, { recursive: true });
          await copyFile(src, path.join(destDir, "SKILL.md"));
          snapshotSkillUpdatedAt[skill.slug] = skill.updatedAt;
        }
      }

      const mergeCandidates = computeMergeCandidates(registry);
      await atomicWriteJson(path.join(stagingMetaDir, "registry.json"), registry);
      await atomicWriteJson(path.join(stagingDir, "MERGE_CANDIDATES.json"), {
        generatedAt: new Date().toISOString(),
        baseVersion: registry.version,
        wikiRoot: this.rootDir,
        groups: mergeCandidates,
      });
      await atomicWriteFile(path.join(stagingDir, "index.md"), renderIndexMarkdown(registry));

      return {
        runId,
        baseVersion: registry.version,
        stagingDir,
        snapshotCardVersions,
        snapshotSkillUpdatedAt,
        mergeCandidates,
      };
    });
  }

  /**
   * Phase 3 of atomic organize: validates all staged cards & skills under exclusive lock,
   * merges safely with any concurrent inserts that arrived after `snapshot.baseVersion`,
   * and commits atomically (or rejects completely without corrupting live wiki data).
   */
  async commitOrganizeSnapshot(snapshot: OrganizeSnapshot): Promise<OrganizeCommitResult> {
    return withAtomicLock(this.rootDir, async () => {
      const liveRegistry = await this.ensureStructureUnlocked();
      const stagingCardsDir = path.join(snapshot.stagingDir, "cards");
      const stagingSkillsDir = path.join(snapshot.stagingDir, "skills");

      // 1. Collect & validate all staged skills first.
      const stagedSkills = new Map<string, { meta: WikiSkillMeta; markdown: string }>();
      if (await pathExists(stagingSkillsDir)) {
        const skillEntries = await readdir(stagingSkillsDir, { withFileTypes: true });
        for (const entry of skillEntries) {
          if (!entry.isDirectory()) continue;
          const slug = normalizeSlug(entry.name);
          const skillPath = path.join(stagingSkillsDir, entry.name, "SKILL.md");
          if (!(await pathExists(skillPath))) continue;
          const markdown = await readFile(skillPath, "utf8");
          const parsed = parseSkillMarkdown(markdown, slug);
          stagedSkills.set(slug, {
            meta: {
              slug,
              title: parsed.title,
              description: parsed.description,
              relPath: `skills/${slug}/SKILL.md`,
              updatedAt: parsed.updatedAt,
            },
            markdown,
          });
        }
      }

      // 2. Collect & strictly validate all staged cards (4-section schema + valid skill refs + existing assets).
      const stagedCards = new Map<string, { meta: WikiCardMeta; markdown: string }>();
      if (await pathExists(stagingCardsDir)) {
        const cardFiles = await readdir(stagingCardsDir);
        for (const file of cardFiles) {
          if (!file.endsWith(".md")) continue;
          const fileId = file.slice(0, -3);
          const raw = await readFile(path.join(stagingCardsDir, file), "utf8");
          const parsed = parseAndValidateCardMarkdown(raw, fileId);

          for (const skillSlug of parsed.meta.skillRefs) {
            const existsInStaged = stagedSkills.has(skillSlug);
            const existsInLive = Boolean(liveRegistry.skills[skillSlug]);
            if (!existsInStaged && !existsInLive) {
              throw new Error(
                `Staged card "${fileId}" references missing skill "${skillSlug}". Organize commit aborted.`,
              );
            }
          }

          for (const asset of [...parsed.meta.effectAssets, ...parsed.meta.evidenceAssets]) {
            const assetAbs = path.join(this.rootDir, asset.archivedRelPath);
            if (!(await pathExists(assetAbs))) {
              throw new Error(
                `Staged card "${fileId}" references missing archived asset "${asset.archivedRelPath}". Organize commit aborted.`,
              );
            }
          }

          stagedCards.set(fileId, { meta: parsed.meta, markdown: raw });
        }
      }

      // 3. Reconcile staged state with concurrent live changes since `baseVersion`.
      const preservedConcurrentCards: string[] = [];
      const conflicts: Array<{ cardId: string; reason: string }> = [];
      const mergedOrUpdatedCards: string[] = [];
      const removedCards: string[] = [];
      const updatedSkills: string[] = [];
      const now = new Date().toISOString();

      const nextCards: Record<string, WikiCardMeta> = {};
      const cardsToWrite: Array<{ id: string; markdown: string }> = [];
      const cardsToDelete: string[] = [];

      // Keep cards inserted concurrently after snapshot creation.
      for (const [liveId, liveMeta] of Object.entries(liveRegistry.cards)) {
        if (!(liveId in snapshot.snapshotCardVersions)) {
          nextCards[liveId] = liveMeta;
          preservedConcurrentCards.push(liveId);
        }
      }

      // Reconcile every card present in the snapshot or newly created by organizer.
      const allStagedAndSnapshotIds = new Set<string>([
        ...Object.keys(snapshot.snapshotCardVersions),
        ...stagedCards.keys(),
      ]);

      for (const cardId of allStagedAndSnapshotIds) {
        const snapshotVersion = snapshot.snapshotCardVersions[cardId];
        const liveMeta = liveRegistry.cards[cardId];
        const staged = stagedCards.get(cardId);

        const changedConcurrentlyInLive =
          snapshotVersion !== undefined &&
          liveMeta !== undefined &&
          liveMeta.version !== snapshotVersion;

        if (!staged) {
          // Organizer removed this card (e.g., merged into a canonical card).
          if (changedConcurrentlyInLive) {
            // Live card was updated concurrently while organizer tried to delete/merge it -> preserve live.
            nextCards[cardId] = liveMeta;
            conflicts.push({
              cardId,
              reason:
                "Card was updated concurrently during organize; preserved live version instead of removing.",
            });
          } else if (liveMeta) {
            cardsToDelete.push(cardId);
            removedCards.push(cardId);
          }
          continue;
        }

        if (changedConcurrentlyInLive) {
          nextCards[cardId] = liveMeta;
          conflicts.push({
            cardId,
            reason:
              "Card was updated concurrently during organize; preserved newer live version.",
          });
          continue;
        }

        // Either unchanged, updated by organizer, or newly synthesized canonical merged card.
        const bumpedMeta: WikiCardMeta = {
          ...staged.meta,
          version: Math.max(staged.meta.version, (liveMeta?.version ?? 0) + 1),
          updatedAt: now,
        };

        // Check if actual content changed compared to live card.
        let contentChanged = !liveMeta;
        if (liveMeta) {
          const livePath = path.join(this.cardsDir, `${cardId}.md`);
          const liveContent = (await pathExists(livePath))
            ? await readFile(livePath, "utf8")
            : "";
          contentChanged = liveContent.trim() !== staged.markdown.trim();
        }

        if (contentChanged) {
          const reparsed = parseAndValidateCardMarkdown(staged.markdown, cardId);
          const finalMd = renderCardMarkdown({
            meta: bumpedMeta,
            problem: reparsed.problem,
            solution: reparsed.solution,
            effect: reparsed.effect,
            evidence: reparsed.evidence,
          });
          nextCards[cardId] = bumpedMeta;
          cardsToWrite.push({ id: cardId, markdown: finalMd });
          mergedOrUpdatedCards.push(cardId);
        } else if (liveMeta) {
          nextCards[cardId] = liveMeta;
        }
      }

      // Reconcile skills (preserve concurrently added live skills).
      const nextSkills: Record<string, WikiSkillMeta> = { ...liveRegistry.skills };
      const skillsToWrite: Array<{ slug: string; markdown: string }> = [];
      for (const [slug, stagedSkill] of stagedSkills.entries()) {
        const liveSkillPath = path.join(this.skillsDir, slug, "SKILL.md");
        const liveContent = (await pathExists(liveSkillPath))
          ? await readFile(liveSkillPath, "utf8")
          : "";
        if (liveContent.trim() !== stagedSkill.markdown.trim()) {
          nextSkills[slug] = { ...stagedSkill.meta, updatedAt: now };
          skillsToWrite.push({ slug, markdown: stagedSkill.markdown });
          updatedSkills.push(slug);
        }
      }

      // 4. Commit all file writes atomically.
      for (const skill of skillsToWrite) {
        await atomicWriteFile(path.join(this.skillsDir, skill.slug, "SKILL.md"), skill.markdown);
      }
      for (const card of cardsToWrite) {
        await atomicWriteFile(path.join(this.cardsDir, `${card.id}.md`), card.markdown);
      }
      for (const cardId of cardsToDelete) {
        await rm(path.join(this.cardsDir, `${cardId}.md`), { force: true });
      }

      liveRegistry.cards = nextCards;
      liveRegistry.skills = nextSkills;
      liveRegistry.version += 1;
      liveRegistry.updatedAt = now;
      liveRegistry.lastOrganizedAt = now;
      liveRegistry.cardsSinceLastOrganize = preservedConcurrentCards.length;
      rebuildReverseMaps(liveRegistry);

      await atomicWriteJson(this.registryPath, liveRegistry);
      await atomicWriteFile(this.indexPath, renderIndexMarkdown(liveRegistry));

      const summary = `Organize ${snapshot.runId} committed (v${liveRegistry.version}): updated/merged=${mergedOrUpdatedCards.length}, removed=${removedCards.length}, skillsUpdated=${updatedSkills.length}, preservedConcurrent=${preservedConcurrentCards.length}, conflicts=${conflicts.length}`;
      await this.appendLogUnlocked(`ORGANIZE_COMMIT ${summary}`);

      return {
        committed: true,
        newVersion: liveRegistry.version,
        mergedOrUpdatedCards,
        removedCards,
        preservedConcurrentCards,
        conflicts,
        updatedSkills,
        summary,
      };
    });
  }
}
