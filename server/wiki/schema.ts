import path from "node:path";
import { z } from "zod";
import {
  WikiAssetRefSchema,
  WikiCardRelationSchema,
  type WikiAssetRef,
  type WikiCardMeta,
  type WikiCardRelation,
  type WikiConceptMeta,
} from "../../shared/types.js";

export const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || !SLUG_REGEX.test(cleaned)) {
    throw new Error(
      `Invalid slug "${raw}". Must contain lowercase ASCII letters, digits, "-" or "_".`,
    );
  }
  return cleaned;
}

export const LocalFileInputSchema = z.object({
  path: z.string().min(1, "本地文件路径不能为空"),
  description: z.string().min(1, "文件用途/说明不能为空"),
});
export type LocalFileInput = z.infer<typeof LocalFileInputSchema>;

export const NewSkillInputSchema = z.object({
  slug: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  content: z.string().min(1),
});
export type NewSkillInput = z.infer<typeof NewSkillInputSchema>;

export const InsertCardInputSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1, "卡片标题不能为空"),
  project: z.string().min(1, "所属项目名称不能为空"),
  authorRole: z.enum(["worker", "verifier", "organizer", "manual"]).default("verifier"),
  tags: z.array(z.string().min(1)).default([]),
  problem: z.string().min(1, "「问题」部分不能为空"),
  solution: z.string().min(1, "「解决方案」部分不能为空"),
  skillRefs: z.array(z.string().min(1)).min(1, "「解决方案」必须至少引用一个 wiki/skills 下的 skill"),
  newSkills: z.array(NewSkillInputSchema).default([]),
  effect: z.string().min(1, "「效果」部分不能为空"),
  effectFiles: z
    .array(LocalFileInputSchema)
    .min(1, "「效果」部分必须至少引用一个本机真实存在的文件"),
  evidence: z.string().min(1, "「证据」部分不能为空"),
  evidenceFiles: z
    .array(LocalFileInputSchema)
    .min(1, "「证据」部分必须至少引用一个本机真实存在的文件"),
  relations: z.array(WikiCardRelationSchema).default([]),
  relatedCards: z.array(z.string().min(1)).default([]),
  mergedFrom: z.array(z.string().min(1)).default([]),
});
export type InsertCardInput = z.infer<typeof InsertCardInputSchema>;

export interface ParsedWikiCard {
  meta: WikiCardMeta;
  problem: string;
  solution: string;
  effect: string;
  evidence: string;
  rawMarkdown: string;
}

export interface ParsedWikiConcept {
  meta: WikiConceptMeta;
  body: string;
  rawMarkdown: string;
}

/**
 * Generates SCHEMA.md placed at the root of `~/.rsi-wiki` (Karpathy's "Schema layer"),
 * guiding Wiki Query / Ingest / Organize agents on exact conventions and structural gates.
 */
export function renderWikiSchemaMd(): string {
  return [
    "# Shared LLM Wiki Schema（Karpathy LLM Wiki 规范）",
    "",
    "本目录是跨项目共享的 **LLM Wiki**，采用三层架构：",
    "1. **原始不可变层（`raw/assets/sha256/`）**：本机效果/证据文件按内容 SHA-256 归档，只读不可修改或删除。",
    "2. **Wiki 编译层（`cards/`、`concepts/`、`skills/`、`index.md`、`log.md`）**：由 Wiki Agent 持续总结、建链、修订与策展。",
    "3. **规则层（本文件 + 后台校验闸门）**：每次写入或整理提交前，规则程序都会强校验结构、引用与关系合法性。",
    "",
    "## 一、经验卡片规范（`cards/<card-id>.md`）",
    "",
    "每张卡片顶部必须使用 **JSON frontmatter**（位于两条 `---` 之间），且 `id` 必须与文件名 `<card-id>` 完全一致：",
    "",
    "```markdown",
    "---",
    "{",
    '  "id": "card-20260410-example",',
    '  "title": "卡片标题",',
    '  "project": "所属项目名",',
    '  "authorRole": "verifier",',
    '  "tags": ["tag1", "tag2"],',
    '  "skillRefs": ["my-skill-slug"],',
    '  "effectAssets": [{ "originalPath": "...", "archivedRelPath": "raw/assets/sha256/...", "sha256": "...", "description": "...", "fileName": "...", "sizeBytes": 123 }],',
    '  "evidenceAssets": [{ "originalPath": "...", "archivedRelPath": "raw/assets/sha256/...", "sha256": "...", "description": "...", "fileName": "...", "sizeBytes": 456 }],',
    '  "relations": [',
    '    { "targetId": "card-older-id", "type": "extends", "note": "在旧方案基础上补充了超时重试" }',
    "  ],",
    '  "relatedCards": ["card-older-id"],',
    '  "mergedFrom": [],',
    '  "summary": "一句话概括问题 -> 效果",',
    '  "createdAt": "2026-04-10T00:00:00.000Z",',
    '  "updatedAt": "2026-04-10T00:00:00.000Z",',
    '  "version": 1',
    "}",
    "---",
    "",
    "# 卡片标题",
    "",
    "## 问题",
    "...",
    "",
    "## 解决方案",
    "...",
    "",
    "### 引用 Skills",
    "- [skill: my-skill-slug](../skills/my-skill-slug/SKILL.md)",
    "",
    "## 效果",
    "...",
    "",
    "### 归档效果文件",
    "- [result.json](../raw/assets/sha256/...) ...",
    "",
    "## 证据",
    "...",
    "",
    "### 归档证据文件",
    "- [verify.log](../raw/assets/sha256/...) ...",
    "",
    "## 关联关系",
    "- **extends** → [card-older-id](./card-older-id.md)：在旧方案基础上补充了超时重试",
    "```",
    "",
    "### 强校验硬规则（任一条不满足都会被后台拒绝提交）",
    "1. 正文必须同时包含四个非空二级标题：`## 问题`、`## 解决方案`、`## 效果`、`## 证据`。",
    "2. `skillRefs` 至少 1 项，且每一项都必须对应已存在的 `skills/<slug>/SKILL.md`（若尚无合适 skill，本次操作中直接新建 `skills/<slug>/SKILL.md`）。",
    "3. `effectAssets` 与 `evidenceAssets` 各至少 1 项，且每条记录的 `archivedRelPath` 必须真实存在于归档目录中（不要凭空编造路径或 sha256）。",
    "4. `relations` 中每条关系的 `type` 必须是 `extends`（延伸增强）、`supersedes`（替代旧方案）、`contradicts`（结论矛盾待调和）、`related`（相关参考）之一，且 `targetId` 必须指向真实存在的其他卡片 ID（不可指向不存在的卡片，也不可自指）。",
    "5. **严禁悬空节点（卡片是唯一索引入口）**：",
    "   - `skills/` 下的每一个 skill 都必须被至少 1 张存活卡片引用（外部导入的 skill 文件必须被本次新增/更新的卡片引用；合并/重命名旧 skill 时必须删除不再被引用的旧目录）；",
    "   - 任何原本被引用的归档效果/证据文件（`raw/assets/sha256/...`）在合并或更新卡片时不得丢失引用变成 0 引用悬空文件；",
    "   - `concepts/` 下的每一个概念页必须至少关联 1 张存活卡片（`cardIds.length >= 1`）。",
    "",
    "## 二、阅读型 Skill 文档规范（`skills/<slug>/SKILL.md`）",
    "- `slug` 仅用小写英文字母、数字、`-` 或 `_`。",
    "- 顶部 JSON frontmatter 包含 `slug`、`title`、`description`、`updatedAt`，正文写清楚可跨项目复用的操作步骤与避坑点。",
    "",
    "## 三、跨项目概念 / 主题综合页规范（`concepts/<slug>.md`）",
    "- 当某类共性问题、架构模式或领域主题涉及多张卡片（或跨项目复用）时，在 `concepts/<slug>.md` 维护综合页。",
    "- 顶部 JSON frontmatter 包含 `slug`、`title`、`summary`、`cardIds`（关联的所有卡片 ID）、`skillRefs`、`updatedAt`。",
    "- 正文汇总该主题的演进脉络、当前推荐做法、已知反例/矛盾以及对应卡片与 skill 链接。",
    "",
  ].join("\n");
}

export function renderSkillMarkdown(input: {
  slug: string;
  title: string;
  description: string;
  content: string;
  updatedAt: string;
}): string {
  const fm = {
    slug: input.slug,
    title: input.title,
    description: input.description,
    updatedAt: input.updatedAt,
  };
  return [
    "---",
    JSON.stringify(fm, null, 2),
    "---",
    "",
    `# ${input.title}`,
    "",
    `> ${input.description}`,
    "",
    input.content.trim(),
    "",
  ].join("\n");
}

export function parseSkillMarkdown(
  markdown: string,
  fallbackSlug: string,
): {
  slug: string;
  title: string;
  description: string;
  updatedAt: string;
  body: string;
} {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const rawMeta = fmMatch[1].trim();
    const body = fmMatch[2].trim();
    try {
      const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
      return {
        slug: typeof parsed.slug === "string" && parsed.slug ? parsed.slug : fallbackSlug,
        title: typeof parsed.title === "string" && parsed.title ? parsed.title : fallbackSlug,
        description:
          typeof parsed.description === "string" && parsed.description
            ? parsed.description
            : "Skill documentation",
        updatedAt:
          typeof parsed.updatedAt === "string" && parsed.updatedAt
            ? parsed.updatedAt
            : new Date().toISOString(),
        body,
      };
    } catch {
      const map: Record<string, string> = {};
      for (const line of rawMeta.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          const key = line.slice(0, idx).trim();
          const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
          map[key] = val;
        }
      }
      return {
        slug: map.slug || fallbackSlug,
        title: map.title || fallbackSlug,
        description: map.description || "Skill documentation",
        updatedAt: map.updatedAt || new Date().toISOString(),
        body,
      };
    }
  }
  const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? fallbackSlug;
  return {
    slug: fallbackSlug,
    title: heading,
    description: "Skill documentation",
    updatedAt: new Date().toISOString(),
    body: markdown.trim(),
  };
}

export function renderConceptMarkdown(input: {
  meta: WikiConceptMeta;
  body: string;
}): string {
  return [
    "---",
    JSON.stringify(input.meta, null, 2),
    "---",
    "",
    `# ${input.meta.title}`,
    "",
    `> ${input.meta.summary}`,
    "",
    input.body.trim(),
    "",
  ].join("\n");
}

export function parseConceptMarkdown(
  markdown: string,
  expectedSlug: string,
): ParsedWikiConcept {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const rawMeta = fmMatch[1].trim();
    const body = fmMatch[2].trim();
    try {
      const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
      const slug =
        typeof parsed.slug === "string" && parsed.slug
          ? normalizeSlug(parsed.slug)
          : normalizeSlug(expectedSlug);
      const title =
        typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : slug;
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.slice(0, 160) ??
            title;
      const cardIds = Array.isArray(parsed.cardIds)
        ? parsed.cardIds.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        : [];
      const skillRefs = Array.isArray(parsed.skillRefs)
        ? parsed.skillRefs
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map(normalizeSlug)
        : [];
      const updatedAt =
        typeof parsed.updatedAt === "string" && parsed.updatedAt
          ? parsed.updatedAt
          : new Date().toISOString();
      return {
        meta: {
          slug,
          title,
          summary,
          relPath: `concepts/${slug}.md`,
          cardIds: [...new Set(cardIds)],
          skillRefs: [...new Set(skillRefs)],
          updatedAt,
        },
        body,
        rawMarkdown: markdown,
      };
    } catch {
      // Fallback below
    }
  }
  const slug = normalizeSlug(expectedSlug);
  const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? slug;
  const summary =
    markdown
      .split(/\r?\n/)
      .find((l) => l.trim() && !l.startsWith("#"))
      ?.replace(/^>\s*/, "")
      .trim()
      .slice(0, 160) ?? heading;
  return {
    meta: {
      slug,
      title: heading,
      summary,
      relPath: `concepts/${slug}.md`,
      cardIds: [],
      skillRefs: [],
      updatedAt: new Date().toISOString(),
    },
    body: markdown.trim(),
    rawMarkdown: markdown,
  };
}

export function normalizeRelations(
  relations: readonly WikiCardRelation[] | undefined,
  relatedCards: readonly string[] | undefined,
  selfId: string,
): { relations: WikiCardRelation[]; relatedCards: string[] } {
  const dedup = new Map<string, WikiCardRelation>();
  for (const rel of relations ?? []) {
    const targetId = rel.targetId.trim();
    if (!targetId || targetId === selfId) continue;
    const key = `${rel.type}:${targetId}`;
    dedup.set(key, {
      targetId,
      type: rel.type,
      ...(rel.note?.trim() ? { note: rel.note.trim() } : {}),
    });
  }
  for (const legacyId of relatedCards ?? []) {
    const targetId = legacyId.trim();
    if (!targetId || targetId === selfId) continue;
    const alreadyLinked = [...dedup.values()].some((r) => r.targetId === targetId);
    if (!alreadyLinked) {
      dedup.set(`related:${targetId}`, { targetId, type: "related" });
    }
  }
  const normalizedRelations = [...dedup.values()];
  const normalizedRelated = [...new Set(normalizedRelations.map((r) => r.targetId))];
  return {
    relations: normalizedRelations,
    relatedCards: normalizedRelated,
  };
}

export function renderCardMarkdown(card: {
  meta: WikiCardMeta;
  problem: string;
  solution: string;
  effect: string;
  evidence: string;
}): string {
  const { relations, relatedCards } = normalizeRelations(
    card.meta.relations,
    card.meta.relatedCards,
    card.meta.id,
  );
  const meta: WikiCardMeta = {
    ...card.meta,
    relations,
    relatedCards,
  };
  const { problem, solution, effect, evidence } = card;
  const skillLines = meta.skillRefs.map(
    (slug) => `- [skill: ${slug}](../skills/${slug}/SKILL.md)`,
  );
  const effectFileLines = meta.effectAssets.map(
    (asset) =>
      `- [${asset.fileName}](../${asset.archivedRelPath}) (sha256: \`${asset.sha256.slice(0, 16)}\`, 原路径: \`${asset.originalPath}\`): ${asset.description}`,
  );
  const evidenceFileLines = meta.evidenceAssets.map(
    (asset) =>
      `- [${asset.fileName}](../${asset.archivedRelPath}) (sha256: \`${asset.sha256.slice(0, 16)}\`, 原路径: \`${asset.originalPath}\`): ${asset.description}`,
  );

  const relationSection =
    meta.relations.length > 0
      ? [
          "## 关联关系",
          "",
          ...meta.relations.map(
            (rel) =>
              `- **${rel.type}** → [${rel.targetId}](./${rel.targetId}.md)${rel.note ? `：${rel.note}` : ""}`,
          ),
          "",
        ]
      : [];

  return [
    "---",
    JSON.stringify(meta, null, 2),
    "---",
    "",
    `# ${meta.title}`,
    "",
    "## 问题",
    "",
    problem.trim(),
    "",
    "## 解决方案",
    "",
    solution.trim(),
    "",
    "### 引用 Skills",
    "",
    ...skillLines,
    "",
    "## 效果",
    "",
    effect.trim(),
    "",
    "### 归档效果文件",
    "",
    ...effectFileLines,
    "",
    "## 证据",
    "",
    evidence.trim(),
    "",
    "### 归档证据文件",
    "",
    ...evidenceFileLines,
    "",
    ...relationSection,
  ].join("\n");
}

function extractSection(body: string, heading: string): string {
  const lines = body.split(/\r?\n/);
  const targetHeader = `## ${heading}`;
  let collecting = false;
  const collected: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!collecting) {
      if (trimmed === targetHeader) {
        collecting = true;
      }
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n").trim();
}

function stripSubsection(section: string, subHeading: string): string {
  const lines = section.split(/\r?\n/);
  const targetSub = `### ${subHeading}`;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.trim() === targetSub) {
      break;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

const CardMetaStrictSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  project: z.string().min(1),
  authorRole: z.enum(["worker", "verifier", "organizer", "manual"]),
  tags: z.array(z.string()).default([]),
  skillRefs: z.array(z.string().min(1)).min(1),
  effectAssets: z.array(WikiAssetRefSchema).min(1),
  evidenceAssets: z.array(WikiAssetRefSchema).min(1),
  relations: z.array(WikiCardRelationSchema).default([]),
  relatedCards: z.array(z.string()).default([]),
  mergedFrom: z.array(z.string()).default([]),
  summary: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  version: z.number().int().positive(),
});

/**
 * Parses and strictly validates a wiki card markdown file against the 4-section contract.
 * Used for both ingest and organize staging validation before atomic commit.
 */
export function parseAndValidateCardMarkdown(
  markdown: string,
  expectedCardId?: string,
): ParsedWikiCard {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) {
    throw new Error(`Card ${expectedCardId ?? "<unknown>"} is missing JSON frontmatter block.`);
  }
  let rawMeta: unknown;
  try {
    rawMeta = JSON.parse(fmMatch[1].trim());
  } catch (error) {
    throw new Error(
      `Card ${expectedCardId ?? "<unknown>"} has invalid JSON frontmatter: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const parsedMeta = CardMetaStrictSchema.parse(rawMeta);
  if (expectedCardId && parsedMeta.id !== expectedCardId) {
    throw new Error(
      `Card frontmatter id "${parsedMeta.id}" does not match file id "${expectedCardId}".`,
    );
  }
  const { relations, relatedCards } = normalizeRelations(
    parsedMeta.relations,
    parsedMeta.relatedCards,
    parsedMeta.id,
  );
  const meta: WikiCardMeta = {
    ...parsedMeta,
    skillRefs: [...new Set(parsedMeta.skillRefs.map(normalizeSlug))],
    relations,
    relatedCards,
  };

  const body = fmMatch[2];
  const problem = extractSection(body, "问题");
  const solutionRaw = extractSection(body, "解决方案");
  const effectRaw = extractSection(body, "效果");
  const evidenceRaw = extractSection(body, "证据");

  const solution = stripSubsection(solutionRaw, "引用 Skills");
  const effect = stripSubsection(effectRaw, "归档效果文件");
  const evidence = stripSubsection(evidenceRaw, "归档证据文件");

  if (!problem) {
    throw new Error(`Card "${meta.id}" is missing non-empty "## 问题" section.`);
  }
  if (!solution) {
    throw new Error(`Card "${meta.id}" is missing non-empty "## 解决方案" section.`);
  }
  if (!effect) {
    throw new Error(`Card "${meta.id}" is missing non-empty "## 效果" section.`);
  }
  if (!evidence) {
    throw new Error(`Card "${meta.id}" is missing non-empty "## 证据" section.`);
  }

  return {
    meta,
    problem,
    solution,
    effect,
    evidence,
    rawMarkdown: markdown,
  };
}

export function safeAssetFilename(originalPath: string): string {
  const base = path.basename(originalPath).replace(/[^a-zA-Z0-9._-]+/g, "_");
  return base || "artifact.bin";
}

export function buildCardSummary(problem: string, effect: string): string {
  const cleanProblem = problem.replace(/\s+/g, " ").trim().slice(0, 120);
  const cleanEffect = effect.replace(/\s+/g, " ").trim().slice(0, 100);
  return `${cleanProblem} -> ${cleanEffect}`;
}

export function collectAssetHashes(card: {
  effectAssets: readonly WikiAssetRef[];
  evidenceAssets: readonly WikiAssetRef[];
}): string[] {
  const set = new Set<string>();
  for (const asset of card.effectAssets) set.add(asset.sha256);
  for (const asset of card.evidenceAssets) set.add(asset.sha256);
  return [...set];
}
