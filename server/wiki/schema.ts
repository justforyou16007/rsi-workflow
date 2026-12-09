import path from "node:path";
import { z } from "zod";
import { WikiAssetRefSchema, type WikiAssetRef, type WikiCardMeta } from "../../shared/types.js";

export const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || !SLUG_REGEX.test(cleaned)) {
    throw new Error(`Invalid slug "${raw}". Must contain lowercase ASCII letters, digits, "-" or "_".`);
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

export function parseSkillMarkdown(markdown: string, fallbackSlug: string): {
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
      // Fallback to simple YAML key: value parsing if edited manually by organizer.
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

export function renderCardMarkdown(card: {
  meta: WikiCardMeta;
  problem: string;
  solution: string;
  effect: string;
  evidence: string;
}): string {
  const { meta, problem, solution, effect, evidence } = card;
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

  const relatedSection =
    meta.relatedCards.length > 0
      ? [
          "## 关联卡片",
          "",
          ...meta.relatedCards.map((id) => `- [${id}](./${id}.md)`),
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
    ...relatedSection,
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
  tags: z.array(z.string()),
  skillRefs: z.array(z.string().min(1)).min(1),
  effectAssets: z.array(WikiAssetRefSchema).min(1),
  evidenceAssets: z.array(WikiAssetRefSchema).min(1),
  relatedCards: z.array(z.string()).default([]),
  mergedFrom: z.array(z.string()).default([]),
  summary: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  version: z.number().int().positive(),
});

/**
 * Parses and strictly validates a wiki card markdown file against the 4-section contract.
 * Used both when reading cards and when validating organizer staging output before atomic commit.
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
  const meta = CardMetaStrictSchema.parse(rawMeta);
  if (expectedCardId && meta.id !== expectedCardId) {
    throw new Error(
      `Card frontmatter id "${meta.id}" does not match file id "${expectedCardId}".`,
    );
  }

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
