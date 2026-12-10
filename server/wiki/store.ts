import { createHash, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  WikiAssetRef,
  WikiCardMeta,
  WikiConceptMeta,
  WikiRelationType,
  WikiSkillMeta,
} from "../../shared/types.js";
import { atomicWriteFile, atomicWriteJson, expandHomePath, withAtomicLock } from "./lock.js";
import {
  buildCardSummary,
  collectAssetHashes,
  InsertCardInputSchema,
  normalizeRelations,
  normalizeSlug,
  parseAndValidateCardMarkdown,
  parseConceptMarkdown,
  parseSkillMarkdown,
  renderCardMarkdown,
  renderSkillMarkdown,
  renderWikiSchemaMd,
  safeAssetFilename,
  type InsertCardInput,
  type LocalFileInput,
  type NewSkillInput,
} from "./schema.js";

export interface WikiRegistry {
  schemaVersion: 2;
  version: number;
  updatedAt: string;
  cardsSinceLastOrganize: number;
  lastOrganizedAt: string | null;
  cards: Record<string, WikiCardMeta>;
  concepts: Record<string, WikiConceptMeta>;
  skills: Record<string, WikiSkillMeta>;
  assetHashToCards: Record<string, string[]>;
  skillToCards: Record<string, string[]>;
  incomingRelations: Record<
    string,
    Array<{ sourceId: string; type: WikiRelationType; note?: string }>
  >;
}

export interface MergeCandidateGroup {
  reason: "shared-asset" | "shared-skill";
  key: string;
  cardIds: string[];
}

export interface WikiLintHints {
  orphanCardIds: string[];
  asymmetricRelations: Array<{ fromId: string; toId: string; type: WikiRelationType }>;
  unresolvedContradictions: Array<{ fromId: string; toId: string; note?: string }>;
  suggestedConceptsBySkill: Array<{ skillSlug: string; cardIds: string[] }>;
  danglingSkills: string[];
  danglingAssets: string[];
  emptyConcepts: string[];
}

export interface StagingSnapshot {
  runId: string;
  kind: "query" | "ingest" | "organize";
  baseVersion: number;
  stagingDir: string;
  snapshotCardVersions: Record<string, number>;
  snapshotConceptUpdatedAt: Record<string, string>;
  snapshotSkillUpdatedAt: Record<string, string>;
  snapshotAssetRelPaths: string[];
  mergeCandidates: MergeCandidateGroup[];
  lintHints: WikiLintHints;
}

export interface StagingCommitOptions {
  logAction: "ingest" | "organize";
  logTitle: string;
  resetOrganizeCounter: boolean;
  /**
   * Optional directory inside the staging snapshot holding newly staged raw assets
   * (at `<stagedAssetsDir>/<archivedFileName>`). Validated before commit and promoted
   * into live `raw/assets/sha256/` ONLY once every rule gate passes.
   */
  stagedAssetsDir?: string;
  /**
   * For ingest runs: asset relative paths that were staged from the caller's
   * effectFiles/evidenceFiles and MUST be referenced by at least one created/updated card.
   */
  requiredEffectAssetRelPaths?: string[];
  requiredEvidenceAssetRelPaths?: string[];
  /**
   * For ingest runs importing external skill files: slugs that MUST be referenced by
   * at least one created/updated card so external skills can never become dangling nodes.
   */
  requiredSkillSlugs?: string[];
  /** For ingest runs: at least one card must be created or updated. */
  requireCardMutation?: boolean;
}

export interface StagingCommitResult {
  committed: boolean;
  newVersion: number;
  createdOrUpdatedCards: string[];
  removedCards: string[];
  updatedConcepts: string[];
  removedConcepts: string[];
  updatedSkills: string[];
  removedSkills: string[];
  preservedConcurrentCards: string[];
  conflicts: Array<{ cardId: string; reason: string }>;
  cardsSinceLastOrganize: number;
  lastOrganizedAt: string | null;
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
  concepts: WikiConceptMeta[];
  skills: WikiSkillMeta[];
  totalCards: number;
  totalConcepts: number;
  totalSkills: number;
}

const DEFAULT_REGISTRY = (): WikiRegistry => ({
  schemaVersion: 2,
  version: 0,
  updatedAt: new Date().toISOString(),
  cardsSinceLastOrganize: 0,
  lastOrganizedAt: null,
  cards: {},
  concepts: {},
  skills: {},
  assetHashToCards: {},
  skillToCards: {},
  incomingRelations: {},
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

function normalizeLoadedRegistry(raw: Partial<WikiRegistry>): WikiRegistry {
  const base = DEFAULT_REGISTRY();
  const cards: Record<string, WikiCardMeta> = {};
  for (const [id, c] of Object.entries(raw.cards ?? {})) {
    const { relations, relatedCards } = normalizeRelations(c.relations, c.relatedCards, id);
    cards[id] = {
      ...c,
      id,
      relations,
      relatedCards,
      mergedFrom: c.mergedFrom ?? [],
    };
  }
  const concepts: Record<string, WikiConceptMeta> = {};
  for (const [slug, concept] of Object.entries(raw.concepts ?? {})) {
    concepts[slug] = {
      ...concept,
      slug,
      cardIds: concept.cardIds ?? [],
      skillRefs: concept.skillRefs ?? [],
    };
  }
  const reg: WikiRegistry = {
    schemaVersion: 2,
    version: raw.version ?? base.version,
    updatedAt: raw.updatedAt ?? base.updatedAt,
    cardsSinceLastOrganize: raw.cardsSinceLastOrganize ?? 0,
    lastOrganizedAt: raw.lastOrganizedAt ?? null,
    cards,
    concepts,
    skills: raw.skills ?? {},
    assetHashToCards: {},
    skillToCards: {},
    incomingRelations: {},
  };
  rebuildReverseMaps(reg);
  return reg;
}

function rebuildReverseMaps(registry: WikiRegistry): void {
  const assetMap: Record<string, string[]> = {};
  const skillMap: Record<string, string[]> = {};
  const incoming: WikiRegistry["incomingRelations"] = {};

  for (const card of Object.values(registry.cards)) {
    const normalized = normalizeRelations(card.relations, card.relatedCards, card.id);
    card.relations = normalized.relations;
    card.relatedCards = normalized.relatedCards;

    for (const hash of collectAssetHashes(card)) {
      if (!assetMap[hash]) assetMap[hash] = [];
      if (!assetMap[hash].includes(card.id)) assetMap[hash].push(card.id);
    }
    for (const skill of card.skillRefs) {
      if (!skillMap[skill]) skillMap[skill] = [];
      if (!skillMap[skill].includes(card.id)) skillMap[skill].push(card.id);
    }
    for (const rel of card.relations) {
      if (!incoming[rel.targetId]) incoming[rel.targetId] = [];
      incoming[rel.targetId].push({
        sourceId: card.id,
        type: rel.type,
        ...(rel.note ? { note: rel.note } : {}),
      });
    }
  }

  for (const list of Object.values(assetMap)) list.sort();
  for (const list of Object.values(skillMap)) list.sort();
  for (const list of Object.values(incoming)) {
    list.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  }

  registry.assetHashToCards = assetMap;
  registry.skillToCards = skillMap;
  registry.incomingRelations = incoming;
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

export function computeLintHints(
  registry: WikiRegistry,
  diskAssetRelPaths: readonly string[] = [],
  diskSkillSlugs: readonly string[] = [],
): WikiLintHints {
  const cards = Object.values(registry.cards);
  const orphanCardIds: string[] = [];
  const asymmetricRelations: WikiLintHints["asymmetricRelations"] = [];
  const unresolvedContradictions: WikiLintHints["unresolvedContradictions"] = [];
  const referencedAssetRelPaths = new Set<string>();
  const referencedSkillSlugs = new Set<string>();

  for (const card of cards) {
    for (const s of card.skillRefs) referencedSkillSlugs.add(s);
    for (const a of card.effectAssets) referencedAssetRelPaths.add(a.archivedRelPath);
    for (const a of card.evidenceAssets) referencedAssetRelPaths.add(a.archivedRelPath);

    const incoming = registry.incomingRelations[card.id] ?? [];
    if (card.relations.length === 0 && incoming.length === 0 && cards.length > 1) {
      orphanCardIds.push(card.id);
    }
    for (const rel of card.relations) {
      if (rel.type === "contradicts") {
        unresolvedContradictions.push({
          fromId: card.id,
          toId: rel.targetId,
          ...(rel.note ? { note: rel.note } : {}),
        });
      }
      const target = registry.cards[rel.targetId];
      if (rel.type === "related" && target) {
        const hasBackLink = target.relations.some((r) => r.targetId === card.id);
        if (!hasBackLink) {
          asymmetricRelations.push({
            fromId: card.id,
            toId: rel.targetId,
            type: rel.type,
          });
        }
      }
    }
  }

  const coveredSkills = new Set<string>();
  const emptyConcepts: string[] = [];
  for (const concept of Object.values(registry.concepts)) {
    if (concept.cardIds.length === 0) {
      emptyConcepts.push(concept.slug);
    }
    for (const s of concept.skillRefs) coveredSkills.add(s);
  }
  const suggestedConceptsBySkill: WikiLintHints["suggestedConceptsBySkill"] = [];
  for (const [skillSlug, cardIds] of Object.entries(registry.skillToCards)) {
    if (cardIds.length >= 2 && !coveredSkills.has(skillSlug)) {
      suggestedConceptsBySkill.push({ skillSlug, cardIds: [...cardIds] });
    }
  }

  const allKnownSkills = new Set<string>([
    ...Object.keys(registry.skills),
    ...diskSkillSlugs,
  ]);
  const danglingSkills = [...allKnownSkills]
    .filter((slug) => !referencedSkillSlugs.has(slug))
    .sort();

  const danglingAssets = [...new Set(diskAssetRelPaths)]
    .filter((relPath) => !referencedAssetRelPaths.has(relPath))
    .sort();

  return {
    orphanCardIds: orphanCardIds.sort(),
    asymmetricRelations,
    unresolvedContradictions,
    suggestedConceptsBySkill,
    danglingSkills,
    danglingAssets,
    emptyConcepts: emptyConcepts.sort(),
  };
}

export function countTotalRelations(registry: WikiRegistry): number {
  let count = 0;
  for (const card of Object.values(registry.cards)) {
    count += card.relations.length;
  }
  return count;
}

export function renderIndexMarkdown(registry: WikiRegistry): string {
  const cards = Object.values(registry.cards).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const concepts = Object.values(registry.concepts).sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  const skills = Object.values(registry.skills).sort((a, b) => a.slug.localeCompare(b.slug));
  const mergeCandidates = computeMergeCandidates(registry);
  const lintHints = computeLintHints(registry);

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
    `- Concepts (主题综合页): ${concepts.length}`,
    `- Skills: ${skills.length}`,
    `- Card Relations: ${countTotalRelations(registry)} (Orphans: ${lintHints.orphanCardIds.length})`,
    `- Archived Raw Assets (unique sha256): ${Object.keys(registry.assetHashToCards).length}`,
    `- Cards Since Last Organize: ${registry.cardsSinceLastOrganize}`,
    `- Last Organized: ${registry.lastOrganizedAt ?? "never"}`,
    `- Merge Candidate Groups (shared asset/skill): ${mergeCandidates.length}`,
    "",
    "## Concepts / Topic Syntheses (`concepts/<slug>.md`)",
    "",
  ];

  if (concepts.length === 0) {
    lines.push("_暂无跨项目概念综合页。_", "");
  } else {
    for (const concept of concepts) {
      lines.push(
        `- [${concept.slug}](./${concept.relPath}) — **${concept.title}**: ${concept.summary} (cards: ${concept.cardIds.length}, skills: ${concept.skillRefs.join(", ") || "-"})`,
      );
    }
    lines.push("");
  }

  lines.push("## Skills (`skills/<slug>/SKILL.md`)", "");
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

  lines.push("## Experience Cards by Project (`cards/<id>.md`)", "");
  if (cards.length === 0) {
    lines.push("_暂无知识卡片。_", "");
  } else {
    for (const [project, projectCards] of [...byProject.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      lines.push(`### ${project} (${projectCards.length})`, "");
      for (const card of projectCards) {
        const skillTags = card.skillRefs.map((s) => `\`skill:${s}\``).join(", ");
        const relInfo =
          card.relations.length > 0
            ? ` | Relations: ${card.relations.map((r) => `${r.type}->${r.targetId}`).join(", ")}`
            : "";
        lines.push(
          `- [${card.id}](./cards/${card.id}.md) **${card.title}** (${card.authorRole}) — ${card.summary} | Skills: ${skillTags}${relInfo}`,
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

  get conceptsDir(): string {
    return path.join(this.rootDir, "concepts");
  }

  get skillsDir(): string {
    return path.join(this.rootDir, "skills");
  }

  get rawAssetsDir(): string {
    return path.join(this.rootDir, "raw", "assets", "sha256");
  }

  /** Legacy v0.0.1-v0.0.3 asset path kept readable for backward compatibility. */
  get legacyAssetsDir(): string {
    return path.join(this.rootDir, "assets", "sha256");
  }

  get metaDir(): string {
    return path.join(this.rootDir, "meta");
  }

  get registryPath(): string {
    return path.join(this.metaDir, "registry.json");
  }

  get schemaPath(): string {
    return path.join(this.rootDir, "SCHEMA.md");
  }

  get indexPath(): string {
    return path.join(this.rootDir, "index.md");
  }

  get logPath(): string {
    return path.join(this.rootDir, "log.md");
  }

  get runsDir(): string {
    return path.join(this.rootDir, ".runs");
  }

  private async ensureStructureUnlocked(): Promise<WikiRegistry> {
    await mkdir(this.cardsDir, { recursive: true });
    await mkdir(this.conceptsDir, { recursive: true });
    await mkdir(this.skillsDir, { recursive: true });
    await mkdir(this.rawAssetsDir, { recursive: true });
    await mkdir(this.metaDir, { recursive: true });
    await mkdir(this.runsDir, { recursive: true });

    // Always keep SCHEMA.md present and up-to-date for Wiki agents.
    if (!(await pathExists(this.schemaPath))) {
      await atomicWriteFile(this.schemaPath, renderWikiSchemaMd());
    }

    if (await pathExists(this.registryPath)) {
      const raw = await readFile(this.registryPath, "utf8");
      const parsed = normalizeLoadedRegistry(JSON.parse(raw) as Partial<WikiRegistry>);
      return parsed;
    }

    const initial = DEFAULT_REGISTRY();
    await atomicWriteJson(this.registryPath, initial);
    await atomicWriteFile(this.indexPath, renderIndexMarkdown(initial));
    if (!(await pathExists(this.logPath))) {
      const dateStr = initial.updatedAt.slice(0, 10);
      await atomicWriteFile(
        this.logPath,
        `# Shared LLM Wiki Log\n\n## [${dateStr}] init | Shared LLM Wiki initialized\n- Root: \`${this.rootDir}\`\n\n`,
      );
    }
    return initial;
  }

  private async appendLogUnlocked(
    action: "ingest" | "query" | "organize" | "skill",
    title: string,
    details: string,
  ): Promise<void> {
    const existing = (await pathExists(this.logPath))
      ? await readFile(this.logPath, "utf8")
      : "# Shared LLM Wiki Log\n\n";
    const now = new Date().toISOString();
    const dateStr = now.slice(0, 10);
    const block = `## [${dateStr}] ${action} | ${title}\n- Time: ${now}\n- ${details}\n\n`;
    await atomicWriteFile(
      this.logPath,
      existing.endsWith("\n") ? `${existing}${block}` : `${existing}\n${block}`,
    );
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

  async appendQueryLog(question: string, summary: string): Promise<void> {
    await withAtomicLock(this.rootDir, async () => {
      await this.ensureStructureUnlocked();
      const shortQ = question.replace(/\s+/g, " ").trim().slice(0, 80);
      await this.appendLogUnlocked("query", shortQ || "Wiki query", summary);
    });
  }

  private async scanDiskAssetRelPathsUnlocked(): Promise<string[]> {
    const results: string[] = [];
    const scanDir = async (absDir: string, relPrefix: string) => {
      if (!(await pathExists(absDir))) return;
      const entries = await readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.includes(".tmp-")) continue;
        results.push(path.posix.join(relPrefix, entry.name));
      }
    };
    await scanDir(this.rawAssetsDir, "raw/assets/sha256");
    await scanDir(this.legacyAssetsDir, "assets/sha256");
    return results.sort();
  }

  private async scanDiskSkillSlugsUnlocked(): Promise<string[]> {
    const results: string[] = [];
    if (!(await pathExists(this.skillsDir))) return results;
    const entries = await readdir(this.skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await pathExists(path.join(this.skillsDir, entry.name, "SKILL.md"))) {
        results.push(entry.name);
      }
    }
    return results.sort();
  }

  async listIndex(): Promise<{
    registry: WikiRegistry;
    indexMarkdown: string;
    mergeCandidates: MergeCandidateGroup[];
    lintHints: WikiLintHints;
  }> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const [diskAssets, diskSkills] = await Promise.all([
        this.scanDiskAssetRelPathsUnlocked(),
        this.scanDiskSkillSlugsUnlocked(),
      ]);
      const indexMarkdown = (await pathExists(this.indexPath))
        ? await readFile(this.indexPath, "utf8")
        : renderIndexMarkdown(registry);
      return {
        registry,
        indexMarkdown,
        mergeCandidates: computeMergeCandidates(registry),
        lintHints: computeLintHints(registry, diskAssets, diskSkills),
      };
    });
  }

  /**
   * Direct fast search used by UI search box and fallback when no live Paseo agent is available.
   */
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

      const matchingConcepts = Object.values(registry.concepts)
        .filter((concept) => {
          if (skillFilter && !concept.skillRefs.includes(skillFilter)) return false;
          if (tokens.length === 0) return true;
          const hay = `${concept.slug} ${concept.title} ${concept.summary}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        })
        .sort((a, b) => a.slug.localeCompare(b.slug));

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
        concepts: matchingConcepts,
        skills: matchingSkills,
        totalCards: Object.keys(registry.cards).length,
        totalConcepts: Object.keys(registry.concepts).length,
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
    incomingRelations: Array<{
      sourceId: string;
      sourceTitle: string;
      type: WikiRelationType;
      note?: string;
    }>;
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
      const incomingRaw = registry.incomingRelations[cardId] ?? [];
      const incomingRelations = incomingRaw.map((item) => ({
        sourceId: item.sourceId,
        sourceTitle: registry.cards[item.sourceId]?.title ?? item.sourceId,
        type: item.type,
        ...(item.note ? { note: item.note } : {}),
      }));
      return { meta, markdown, skills, incomingRelations };
    });
  }

  async getConcept(slugInput: string): Promise<{ meta: WikiConceptMeta; markdown: string }> {
    const slug = normalizeSlug(slugInput);
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const conceptPath = path.join(this.conceptsDir, `${slug}.md`);
      if (!(await pathExists(conceptPath))) {
        throw new Error(`Wiki concept "${slug}" not found at concepts/${slug}.md.`);
      }
      const markdown = await readFile(conceptPath, "utf8");
      const meta =
        registry.concepts[slug] ?? parseConceptMarkdown(markdown, slug).meta;
      return { meta, markdown };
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
      const archivedRelPath = path.posix.join("raw", "assets", "sha256", archivedFileName);
      const archivedAbsPath = path.join(this.rawAssetsDir, archivedFileName);

      if (!(await pathExists(archivedAbsPath))) {
        const tempTarget = `${archivedAbsPath}.tmp-${process.pid}-${randomUUID()}`;
        await copyFile(resolved, tempTarget);
        try {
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
   * Pre-validates and copies caller local effect/evidence files ONLY into the isolated
   * staging directory (`<stagingDir>/staged-assets/`), NEVER touching live `raw/assets/sha256/`.
   * Files are promoted into `raw/assets/sha256/` ONLY inside `commitStagingSnapshot` after
   * every rule gate succeeds — so an abandoned/crashed ingest transaction can NEVER leave
   * dangling files in the live wiki.
   */
  async stageLocalFilesIntoDir(
    stagingDir: string,
    effectFiles: LocalFileInput[],
    evidenceFiles: LocalFileInput[],
  ): Promise<{
    stagedAssetsDir: string;
    effectAssets: WikiAssetRef[];
    evidenceAssets: WikiAssetRef[];
  }> {
    if (effectFiles.length === 0) {
      throw new Error("效果部分至少需要提供 1 个本机真实存在的文件（effectFiles）。");
    }
    if (evidenceFiles.length === 0) {
      throw new Error("证据部分至少需要提供 1 个本机真实存在的文件（evidenceFiles）。");
    }
    const stagedAssetsDir = path.join(stagingDir, "staged-assets");
    await mkdir(stagedAssetsDir, { recursive: true });

    const stageOneList = async (files: LocalFileInput[]): Promise<WikiAssetRef[]> => {
      const refs: WikiAssetRef[] = [];
      for (const file of files) {
        const resolved = expandHomePath(file.path);
        if (!(await pathExists(resolved))) {
          throw new Error(`引用的本机文件不存在：${resolved}`);
        }
        const { sha256, sizeBytes } = await hashFileSha256(resolved);
        const fileName = safeAssetFilename(resolved);
        const archivedFileName = `${sha256.slice(0, 16)}-${fileName}`;
        const archivedRelPath = path.posix.join("raw", "assets", "sha256", archivedFileName);
        const stagedAbsPath = path.join(stagedAssetsDir, archivedFileName);
        if (!(await pathExists(stagedAbsPath))) {
          await copyFile(resolved, stagedAbsPath);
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
    };

    const effectAssets = await stageOneList(effectFiles);
    const evidenceAssets = await stageOneList(evidenceFiles);
    return { stagedAssetsDir, effectAssets, evidenceAssets };
  }

  /**
   * Pre-validates and archives local effect/evidence files into the immutable raw layer
   * (`raw/assets/sha256/`). Retained for internal callers.
   */
  async archiveLocalFiles(
    effectFiles: LocalFileInput[],
    evidenceFiles: LocalFileInput[],
  ): Promise<{
    effectAssets: WikiAssetRef[];
    evidenceAssets: WikiAssetRef[];
    newlyCreatedAssetRelPaths: string[];
  }> {
    if (effectFiles.length === 0) {
      throw new Error("效果部分至少需要提供 1 个本机真实存在的文件（effectFiles）。");
    }
    if (evidenceFiles.length === 0) {
      throw new Error("证据部分至少需要提供 1 个本机真实存在的文件（evidenceFiles）。");
    }
    return withAtomicLock(this.rootDir, async () => {
      await this.ensureStructureUnlocked();
      for (const f of [...effectFiles, ...evidenceFiles]) {
        const resolved = expandHomePath(f.path);
        if (!(await pathExists(resolved))) {
          throw new Error(`引用的本机文件不存在：${resolved}`);
        }
        const info = await stat(resolved);
        if (!info.isFile()) {
          throw new Error(`引用的本机路径不是普通文件：${resolved}`);
        }
      }
      const createdAbsPaths: string[] = [];
      try {
        const effectAssets = await this.archiveFilesUnlocked(effectFiles, createdAbsPaths);
        const evidenceAssets = await this.archiveFilesUnlocked(evidenceFiles, createdAbsPaths);
        const newlyCreatedAssetRelPaths = createdAbsPaths.map((abs) =>
          path.relative(this.rootDir, abs).split(path.sep).join("/"),
        );
        return { effectAssets, evidenceAssets, newlyCreatedAssetRelPaths };
      } catch (error) {
        for (const p of createdAbsPaths) {
          await rm(p, { force: true }).catch(() => {});
        }
        throw error;
      }
    });
  }

  /**
   * Safely cleans up newly archived asset files when an ingest run fails before commit,
   * only removing files that are NOT referenced by any live card in the registry.
   */
  async rollbackUnreferencedAssets(assetRelPaths: readonly string[]): Promise<void> {
    if (assetRelPaths.length === 0) return;
    await withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const liveReferenced = new Set<string>();
      for (const card of Object.values(registry.cards)) {
        for (const a of card.effectAssets) liveReferenced.add(a.archivedRelPath);
        for (const a of card.evidenceAssets) liveReferenced.add(a.archivedRelPath);
      }
      for (const rel of assetRelPaths) {
        if (liveReferenced.has(rel)) continue;
        const abs = path.join(this.rootDir, rel);
        await rm(abs, { force: true }).catch(() => {});
      }
    });
  }

  /**
   * Direct programmatic card insert (used by unit tests and deterministic fallback).
   * Enforces the no-dangling-node invariant: every skill in `newSkills` must be referenced
   * by this card's `skillRefs`.
   */
  async insertCard(rawInput: InsertCardInput): Promise<{
    card: WikiCardMeta;
    createdSkills: WikiSkillMeta[];
    cardsSinceLastOrganize: number;
    lastOrganizedAt: string | null;
  }> {
    const input = InsertCardInputSchema.parse(rawInput);
    const normalizedSkillRefs = [...new Set(input.skillRefs.map(normalizeSlug))];
    const skillRefSet = new Set(normalizedSkillRefs);
    const newSkillMap = new Map<string, NewSkillInput>();
    for (const s of input.newSkills) {
      const slug = normalizeSlug(s.slug);
      if (!skillRefSet.has(slug)) {
        throw new Error(
          `新生成的 skill "${slug}" 未被卡片的 skillRefs 引用，禁止产生无卡片引用的悬空 skill。`,
        );
      }
      newSkillMap.set(slug, { ...s, slug });
    }

    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const now = new Date().toISOString();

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

        const { relations, relatedCards } = normalizeRelations(
          input.relations,
          input.relatedCards,
          cardId,
        );

        for (const rel of relations) {
          if (!registry.cards[rel.targetId]) {
            throw new Error(
              `Relation target card "${rel.targetId}" does not exist in wiki.`,
            );
          }
        }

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
          relations,
          relatedCards,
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
          "ingest",
          `${cardMeta.title} (${cardId})`,
          `project=${cardMeta.project}, role=${cardMeta.authorRole}, skills=${cardMeta.skillRefs.join(",")}, relations=${cardMeta.relations.length}, assets=${collectAssetHashes(cardMeta).length}`,
        );

        return {
          card: cardMeta,
          createdSkills,
          cardsSinceLastOrganize: registry.cardsSinceLastOrganize,
          lastOrganizedAt: registry.lastOrganizedAt,
        };
      } catch (error) {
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
   * Creates an isolated snapshot directory under `.runs/<runId>/` under a brief exclusive lock.
   * Used by all 3 agent-driven operations:
   * - `query` (read-only snapshot so query agent never sees half-written state)
   * - `ingest` (writable staging snapshot for agent compilation + rule gate atomic commit)
   * - `organize` (writable staging snapshot with MERGE_CANDIDATES.json + LINT_HINTS.json)
   */
  async createStagingSnapshot(
    runId: string,
    kind: "query" | "ingest" | "organize",
  ): Promise<StagingSnapshot> {
    return withAtomicLock(this.rootDir, async () => {
      const registry = await this.ensureStructureUnlocked();
      const stagingDir = path.join(this.runsDir, runId);
      const stagingCardsDir = path.join(stagingDir, "cards");
      const stagingConceptsDir = path.join(stagingDir, "concepts");
      const stagingSkillsDir = path.join(stagingDir, "skills");
      const stagingMetaDir = path.join(stagingDir, "meta");

      await rm(stagingDir, { recursive: true, force: true });
      await mkdir(stagingCardsDir, { recursive: true });
      await mkdir(stagingConceptsDir, { recursive: true });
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

      const snapshotConceptUpdatedAt: Record<string, string> = {};
      for (const concept of Object.values(registry.concepts)) {
        const src = path.join(this.conceptsDir, `${concept.slug}.md`);
        if (await pathExists(src)) {
          await copyFile(src, path.join(stagingConceptsDir, `${concept.slug}.md`));
          snapshotConceptUpdatedAt[concept.slug] = concept.updatedAt;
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

      const [diskAssets, diskSkills] = await Promise.all([
        this.scanDiskAssetRelPathsUnlocked(),
        this.scanDiskSkillSlugsUnlocked(),
      ]);
      const snapshotAssetRelPaths = new Set<string>();
      for (const card of Object.values(registry.cards)) {
        for (const a of card.effectAssets) snapshotAssetRelPaths.add(a.archivedRelPath);
        for (const a of card.evidenceAssets) snapshotAssetRelPaths.add(a.archivedRelPath);
      }

      const mergeCandidates = computeMergeCandidates(registry);
      const lintHints = computeLintHints(registry, diskAssets, diskSkills);

      await atomicWriteFile(path.join(stagingDir, "SCHEMA.md"), renderWikiSchemaMd());
      await atomicWriteFile(path.join(stagingDir, "index.md"), renderIndexMarkdown(registry));
      await atomicWriteJson(path.join(stagingMetaDir, "registry.json"), registry);

      if (kind === "organize") {
        await atomicWriteJson(path.join(stagingDir, "MERGE_CANDIDATES.json"), {
          generatedAt: new Date().toISOString(),
          baseVersion: registry.version,
          wikiRoot: this.rootDir,
          groups: mergeCandidates,
        });
        await atomicWriteJson(path.join(stagingDir, "LINT_HINTS.json"), {
          generatedAt: new Date().toISOString(),
          baseVersion: registry.version,
          ...lintHints,
        });
      }

      return {
        runId,
        kind,
        baseVersion: registry.version,
        stagingDir,
        snapshotCardVersions,
        snapshotConceptUpdatedAt,
        snapshotSkillUpdatedAt,
        snapshotAssetRelPaths: [...snapshotAssetRelPaths].sort(),
        mergeCandidates,
        lintHints,
      };
    });
  }

  /** Backward-compatible alias for organizer. */
  async createOrganizeSnapshot(runId: string): Promise<StagingSnapshot> {
    return this.createStagingSnapshot(runId, "organize");
  }

  async cleanupStagingSnapshot(stagingDir: string): Promise<void> {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Rule-based validation gate + conflict-safe atomic commit from an agent's staging directory
   * (`ingest` or `organize`) back into the live Shared LLM Wiki.
   *
   * Checks enforced before any live file is mutated:
   * 1. Every staged card strictly conforms to the 4-section schema (`问题`, `解决方案`, `效果`, `证据`).
   * 2. Every referenced `skillRef` exists in staged or live `skills/<slug>/SKILL.md`.
   * 3. Every referenced effect/evidence asset exists in the immutable archive (`raw/assets/sha256/` or legacy `assets/sha256/`).
   * 4. Every relation `targetId` points to a real card in the resulting wiki (no broken links, no self-loops).
   * 5. For `ingest`: every newly archived caller effect/evidence asset is referenced by at least one mutated card.
   * 6. Concurrent inserts that arrived after `baseVersion` are preserved untouched; conflicting edits protect the newer live version.
   */
  async commitStagingSnapshot(
    snapshot: StagingSnapshot,
    options: StagingCommitOptions,
  ): Promise<StagingCommitResult> {
    return withAtomicLock(this.rootDir, async () => {
      const liveRegistry = await this.ensureStructureUnlocked();
      const stagingCardsDir = path.join(snapshot.stagingDir, "cards");
      const stagingConceptsDir = path.join(snapshot.stagingDir, "concepts");
      const stagingSkillsDir = path.join(snapshot.stagingDir, "skills");

      // 1. Collect & parse staged skills
      const stagedSkills = new Map<string, { meta: WikiSkillMeta; markdown: string }>();
      if (await pathExists(stagingSkillsDir)) {
        const skillEntries = await readdir(stagingSkillsDir, { withFileTypes: true });
        for (const entry of skillEntries) {
          if (!entry.isDirectory()) continue;
          const slug = normalizeSlug(entry.name);
          const skillPath = path.join(stagingSkillsDir, entry.name, "SKILL.md");
          if (!(await pathExists(skillPath))) continue;
          const markdown = await readFile(skillPath, "utf8");
          if (!markdown.trim()) {
            throw new Error(`Staged skill "${slug}" has an empty SKILL.md.`);
          }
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

      // 2. Collect & strictly validate all staged cards
      const stagedCards = new Map<
        string,
        {
          meta: WikiCardMeta;
          problem: string;
          solution: string;
          effect: string;
          evidence: string;
          markdown: string;
        }
      >();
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
                `卡片 "${fileId}" 引用了不存在的 skill "${skillSlug}"。请先在 skills/${skillSlug}/SKILL.md 创建该 skill 文档或修正 skillRefs。`,
              );
            }
          }

          for (const asset of [...parsed.meta.effectAssets, ...parsed.meta.evidenceAssets]) {
            const liveAssetAbs = path.join(this.rootDir, asset.archivedRelPath);
            const stagedAssetAbs = options.stagedAssetsDir
              ? path.join(options.stagedAssetsDir, path.basename(asset.archivedRelPath))
              : null;
            const inLive = await pathExists(liveAssetAbs);
            const inStaged = stagedAssetAbs ? await pathExists(stagedAssetAbs) : false;
            if (!inLive && !inStaged) {
              throw new Error(
                `卡片 "${fileId}" 引用了不存在的归档文件 "${asset.archivedRelPath}"。请使用系统提供的真实 archivedRelPath。`,
              );
            }
          }

          stagedCards.set(fileId, {
            meta: parsed.meta,
            problem: parsed.problem,
            solution: parsed.solution,
            effect: parsed.effect,
            evidence: parsed.evidence,
            markdown: raw,
          });
        }
      }

      // 3. Collect & parse staged concepts
      const stagedConcepts = new Map<string, { meta: WikiConceptMeta; markdown: string }>();
      if (await pathExists(stagingConceptsDir)) {
        const conceptFiles = await readdir(stagingConceptsDir);
        for (const file of conceptFiles) {
          if (!file.endsWith(".md")) continue;
          const slug = normalizeSlug(file.slice(0, -3));
          const raw = await readFile(path.join(stagingConceptsDir, file), "utf8");
          if (!raw.trim()) {
            throw new Error(`概念页 "concepts/${slug}.md" 内容不能为空。`);
          }
          const parsed = parseConceptMarkdown(raw, slug);
          stagedConcepts.set(slug, { meta: parsed.meta, markdown: raw });
        }
      }

      // 4. Reconcile cards with any concurrent live changes since baseVersion
      const preservedConcurrentCards: string[] = [];
      const conflicts: Array<{ cardId: string; reason: string }> = [];
      const createdOrUpdatedCards: string[] = [];
      const removedCards: string[] = [];
      const updatedSkills: string[] = [];
      const updatedConcepts: string[] = [];
      const removedConcepts: string[] = [];
      const now = new Date().toISOString();

      const nextCards: Record<string, WikiCardMeta> = {};
      const cardsToWrite: Array<{ id: string; markdown: string }> = [];
      const cardsToDelete: string[] = [];

      // Keep cards inserted concurrently after snapshot creation
      for (const [liveId, liveMeta] of Object.entries(liveRegistry.cards)) {
        if (!(liveId in snapshot.snapshotCardVersions)) {
          nextCards[liveId] = liveMeta;
          preservedConcurrentCards.push(liveId);
        }
      }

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
          if (changedConcurrentlyInLive) {
            nextCards[cardId] = liveMeta;
            conflicts.push({
              cardId,
              reason:
                "Card was updated concurrently during staging run; preserved live version instead of removing.",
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
              "Card was updated concurrently during staging run; preserved newer live version.",
          });
          continue;
        }

        let contentChanged = !liveMeta;
        if (liveMeta) {
          const livePath = path.join(this.cardsDir, `${cardId}.md`);
          const liveContent = (await pathExists(livePath))
            ? await readFile(livePath, "utf8")
            : "";
          contentChanged = liveContent.trim() !== staged.markdown.trim();
        }

        if (contentChanged) {
          const bumpedMeta: WikiCardMeta = {
            ...staged.meta,
            summary:
              staged.meta.summary?.trim() ||
              buildCardSummary(staged.problem, staged.effect),
            createdAt: liveMeta?.createdAt ?? staged.meta.createdAt ?? now,
            updatedAt: now,
            version: Math.max(staged.meta.version, (liveMeta?.version ?? 0) + 1),
          };
          const finalMd = renderCardMarkdown({
            meta: bumpedMeta,
            problem: staged.problem,
            solution: staged.solution,
            effect: staged.effect,
            evidence: staged.evidence,
          });
          nextCards[cardId] = bumpedMeta;
          cardsToWrite.push({ id: cardId, markdown: finalMd });
          createdOrUpdatedCards.push(cardId);
        } else if (liveMeta) {
          nextCards[cardId] = liveMeta;
        }
      }

      // 5. Rule check: validate all card relation targets exist in resulting nextCards!
      for (const [cardId, meta] of Object.entries(nextCards)) {
        for (const rel of meta.relations) {
          if (rel.targetId === cardId) {
            throw new Error(`卡片 "${cardId}" 的关系不能指向自身。`);
          }
          if (!nextCards[rel.targetId]) {
            throw new Error(
              `卡片 "${cardId}" 建立了指向不存在卡片 "${rel.targetId}" 的关系 (${rel.type})。请移除无效链接或修正 targetId。`,
            );
          }
        }
      }

      // 6. Rule check for ingest: ensure at least one card mutated and all caller-archived files were referenced
      if (options.requireCardMutation && createdOrUpdatedCards.length === 0) {
        throw new Error(
          "Wiki 写入 Agent 未新增或修改任何卡片文件（cards/*.md）。请至少创建或更新一张四段式知识卡片。",
        );
      }

      if (
        (options.requiredEffectAssetRelPaths && options.requiredEffectAssetRelPaths.length > 0) ||
        (options.requiredEvidenceAssetRelPaths && options.requiredEvidenceAssetRelPaths.length > 0)
      ) {
        const mutatedEffectPaths = new Set<string>();
        const mutatedEvidencePaths = new Set<string>();
        for (const cardId of createdOrUpdatedCards) {
          const meta = nextCards[cardId];
          if (!meta) continue;
          for (const a of meta.effectAssets) mutatedEffectPaths.add(a.archivedRelPath);
          for (const a of meta.evidenceAssets) mutatedEvidencePaths.add(a.archivedRelPath);
        }
        for (const reqPath of options.requiredEffectAssetRelPaths ?? []) {
          if (!mutatedEffectPaths.has(reqPath)) {
            throw new Error(
              `本次传入的效果归档文件 "${reqPath}" 未被任何新增/修改卡片的 effectAssets 引用。请将其写入卡片的 effectAssets 与「## 效果」部分。`,
            );
          }
        }
        for (const reqPath of options.requiredEvidenceAssetRelPaths ?? []) {
          if (!mutatedEvidencePaths.has(reqPath)) {
            throw new Error(
              `本次传入的证据归档文件 "${reqPath}" 未被任何新增/修改卡片的 evidenceAssets 引用。请将其写入卡片的 evidenceAssets 与「## 证据」部分。`,
            );
          }
        }
      }

      // 6b. Rule check for ingest importing external skills: every requiredSkillSlug must be referenced by at least one mutated card
      if (options.requiredSkillSlugs && options.requiredSkillSlugs.length > 0) {
        const mutatedSkillSlugs = new Set<string>();
        for (const cardId of createdOrUpdatedCards) {
          const meta = nextCards[cardId];
          if (!meta) continue;
          for (const slug of meta.skillRefs) mutatedSkillSlugs.add(slug);
        }
        for (const reqSlug of options.requiredSkillSlugs) {
          if (!mutatedSkillSlugs.has(reqSlug)) {
            throw new Error(
              `外部导入的 skill "${reqSlug}" 未被本次新增或更新的任何卡片引用。所有入库 skill 必须通过卡片的 skillRefs 暴露，禁止悬空入库。`,
            );
          }
        }
      }

      // 6c. No-dangling-asset invariant: every asset that was referenced before this run (in snapshot or live cards)
      // must remain referenced by at least one surviving card in `nextCards`.
      const nextReferencedAssets = new Set<string>();
      const nextReferencedSkills = new Set<string>();
      for (const card of Object.values(nextCards)) {
        for (const slug of card.skillRefs) nextReferencedSkills.add(slug);
        for (const a of card.effectAssets) nextReferencedAssets.add(a.archivedRelPath);
        for (const a of card.evidenceAssets) nextReferencedAssets.add(a.archivedRelPath);
      }

      const previouslyReferencedAssets = new Set<string>(snapshot.snapshotAssetRelPaths);
      for (const liveCard of Object.values(liveRegistry.cards)) {
        for (const a of liveCard.effectAssets) previouslyReferencedAssets.add(a.archivedRelPath);
        for (const a of liveCard.evidenceAssets) previouslyReferencedAssets.add(a.archivedRelPath);
      }

      const orphanedAssets: string[] = [];
      for (const relPath of previouslyReferencedAssets) {
        if (!nextReferencedAssets.has(relPath)) {
          orphanedAssets.push(relPath);
        }
      }
      if (orphanedAssets.length > 0) {
        throw new Error(
          `本次改动导致以下归档效果/证据文件失去所有卡片引用（变成悬空文件）：${orphanedAssets.join(", ")}。合并或更新卡片时必须保留这些文件引用，不允许产生无卡片引用的悬空文件。`,
        );
      }

      // 7. Reconcile skills with strict no-dangling-skill invariant (supports skill merge/removal during organize)
      const nextSkills: Record<string, WikiSkillMeta> = {};
      const skillsToWrite: Array<{ slug: string; markdown: string }> = [];
      const skillsToDelete: string[] = [];
      const removedSkills: string[] = [];

      // Preserve skills added concurrently in live registry after baseVersion
      for (const [liveSlug, liveSkill] of Object.entries(liveRegistry.skills)) {
        if (!(liveSlug in snapshot.snapshotSkillUpdatedAt)) {
          nextSkills[liveSlug] = liveSkill;
        }
      }

      const allSkillSlugs = new Set<string>([
        ...Object.keys(snapshot.snapshotSkillUpdatedAt),
        ...stagedSkills.keys(),
      ]);

      for (const slug of allSkillSlugs) {
        const stagedSkill = stagedSkills.get(slug);
        const liveSkill = liveRegistry.skills[slug];

        if (!stagedSkill) {
          // Agent removed this skill (e.g., merged into a canonical skill).
          if (nextReferencedSkills.has(slug)) {
            throw new Error(
              `Skill "${slug}" 仍被存活卡片引用，不能直接删除。请先将引用卡片的 skillRefs 更新为目标 skill。`,
            );
          }
          if (liveSkill) {
            skillsToDelete.push(slug);
            removedSkills.push(slug);
          }
          continue;
        }

        const liveSkillPath = path.join(this.skillsDir, slug, "SKILL.md");
        const liveContent = (await pathExists(liveSkillPath))
          ? await readFile(liveSkillPath, "utf8")
          : "";
        if (liveContent.trim() !== stagedSkill.markdown.trim()) {
          nextSkills[slug] = { ...stagedSkill.meta, updatedAt: now };
          skillsToWrite.push({ slug, markdown: stagedSkill.markdown });
          updatedSkills.push(slug);
        } else if (liveSkill) {
          nextSkills[slug] = liveSkill;
        } else {
          nextSkills[slug] = { ...stagedSkill.meta, updatedAt: now };
          skillsToWrite.push({ slug, markdown: stagedSkill.markdown });
          updatedSkills.push(slug);
        }
      }

      // Hard no-dangling-skill check: every surviving skill in nextSkills MUST be referenced by >= 1 surviving card!
      const danglingSkills = Object.keys(nextSkills)
        .filter((slug) => !nextReferencedSkills.has(slug))
        .sort();
      if (danglingSkills.length > 0) {
        throw new Error(
          `发现未被任何存活卡片引用的悬空 skill：${danglingSkills.join(", ")}。LLM Wiki 以卡片为唯一入口，不允许存在无卡片引用的 skill——请将它们关联到对应卡片的 skillRefs，或在合并替代后删除不再使用的旧 skills/<slug>/ 目录。`,
        );
      }

      // 8. Reconcile concepts (preserve concurrently added live concepts; enforce >=1 cardIds per concept)
      const nextConcepts: Record<string, WikiConceptMeta> = {};
      const conceptsToWrite: Array<{ slug: string; markdown: string }> = [];
      const conceptsToDelete: string[] = [];

      for (const [liveSlug, liveConcept] of Object.entries(liveRegistry.concepts)) {
        if (!(liveSlug in snapshot.snapshotConceptUpdatedAt)) {
          nextConcepts[liveSlug] = liveConcept;
        }
      }

      const allConceptSlugs = new Set<string>([
        ...Object.keys(snapshot.snapshotConceptUpdatedAt),
        ...stagedConcepts.keys(),
      ]);

      for (const slug of allConceptSlugs) {
        const stagedConcept = stagedConcepts.get(slug);
        const liveConcept = liveRegistry.concepts[slug];
        if (!stagedConcept) {
          if (liveConcept) {
            conceptsToDelete.push(slug);
            removedConcepts.push(slug);
          }
          continue;
        }
        if (stagedConcept.meta.cardIds.length === 0) {
          throw new Error(
            `概念页 "concepts/${slug}.md" 未关联任何卡片（cardIds 为空）。不允许存在无卡片关联的悬空概念页。`,
          );
        }
        for (const sk of stagedConcept.meta.skillRefs) {
          if (!nextSkills[sk]) {
            throw new Error(
              `概念页 "concepts/${slug}.md" 引用了不存在的 skill "${sk}"。`,
            );
          }
        }
        for (const cid of stagedConcept.meta.cardIds) {
          if (!nextCards[cid]) {
            throw new Error(
              `概念页 "concepts/${slug}.md" 引用了不存在的卡片 "${cid}"。`,
            );
          }
        }
        const liveConceptPath = path.join(this.conceptsDir, `${slug}.md`);
        const liveContent = (await pathExists(liveConceptPath))
          ? await readFile(liveConceptPath, "utf8")
          : "";
        if (liveContent.trim() !== stagedConcept.markdown.trim()) {
          nextConcepts[slug] = { ...stagedConcept.meta, updatedAt: now };
          conceptsToWrite.push({ slug, markdown: stagedConcept.markdown });
          updatedConcepts.push(slug);
        } else if (liveConcept) {
          nextConcepts[slug] = liveConcept;
        }
      }

      // 9. Promote staged raw assets (ONLY those actually referenced by surviving cards!) then commit all validated files atomically
      if (options.stagedAssetsDir && (await pathExists(options.stagedAssetsDir))) {
        for (const relPath of nextReferencedAssets) {
          const liveAbs = path.join(this.rootDir, relPath);
          if (await pathExists(liveAbs)) continue;
          const stagedAbs = path.join(options.stagedAssetsDir, path.basename(relPath));
          if (await pathExists(stagedAbs)) {
            await mkdir(path.dirname(liveAbs), { recursive: true });
            const tempTarget = `${liveAbs}.tmp-${process.pid}-${randomUUID()}`;
            await copyFile(stagedAbs, tempTarget);
            try {
              await rename(tempTarget, liveAbs);
            } catch (error) {
              await rm(tempTarget, { force: true }).catch(() => {});
              throw error;
            }
          }
        }
      }

      for (const skill of skillsToWrite) {
        await atomicWriteFile(path.join(this.skillsDir, skill.slug, "SKILL.md"), skill.markdown);
      }
      for (const slug of skillsToDelete) {
        await rm(path.join(this.skillsDir, slug), { recursive: true, force: true });
      }
      for (const card of cardsToWrite) {
        await atomicWriteFile(path.join(this.cardsDir, `${card.id}.md`), card.markdown);
      }
      for (const cardId of cardsToDelete) {
        await rm(path.join(this.cardsDir, `${cardId}.md`), { force: true });
      }
      for (const concept of conceptsToWrite) {
        await atomicWriteFile(
          path.join(this.conceptsDir, `${concept.slug}.md`),
          concept.markdown,
        );
      }
      for (const slug of conceptsToDelete) {
        await rm(path.join(this.conceptsDir, `${slug}.md`), { force: true });
      }

      liveRegistry.cards = nextCards;
      liveRegistry.concepts = nextConcepts;
      liveRegistry.skills = nextSkills;
      liveRegistry.version += 1;
      liveRegistry.updatedAt = now;
      if (options.resetOrganizeCounter) {
        liveRegistry.lastOrganizedAt = now;
        liveRegistry.cardsSinceLastOrganize = preservedConcurrentCards.length;
      } else {
        liveRegistry.cardsSinceLastOrganize += createdOrUpdatedCards.length;
      }
      rebuildReverseMaps(liveRegistry);

      await atomicWriteJson(this.registryPath, liveRegistry);
      await atomicWriteFile(this.indexPath, renderIndexMarkdown(liveRegistry));

      const summary = `${options.logAction.toUpperCase()} ${snapshot.runId} committed (v${liveRegistry.version}): cardsUpdated=${createdOrUpdatedCards.length}, cardsRemoved=${removedCards.length}, conceptsUpdated=${updatedConcepts.length}, skillsUpdated=${updatedSkills.length}, skillsRemoved=${removedSkills.length}, preservedConcurrent=${preservedConcurrentCards.length}, conflicts=${conflicts.length}`;
      await this.appendLogUnlocked(options.logAction, options.logTitle, summary);

      return {
        committed: true,
        newVersion: liveRegistry.version,
        createdOrUpdatedCards,
        removedCards,
        updatedConcepts,
        removedConcepts,
        updatedSkills,
        removedSkills,
        preservedConcurrentCards,
        conflicts,
        cardsSinceLastOrganize: liveRegistry.cardsSinceLastOrganize,
        lastOrganizedAt: liveRegistry.lastOrganizedAt,
        summary,
      };
    });
  }

  /** Backward-compatible organize commit helper. */
  async commitOrganizeSnapshot(snapshot: StagingSnapshot): Promise<StagingCommitResult> {
    return this.commitStagingSnapshot(snapshot, {
      logAction: "organize",
      logTitle: `Organize run ${snapshot.runId}`,
      resetOrganizeCounter: true,
    });
  }
}
