import { z } from "zod";

export const RsiRoleSchema = z.enum(["main", "worker", "verifier"]);
export type RsiRole = z.infer<typeof RsiRoleSchema>;

export const WorkflowRunStatusSchema = z.enum(["running", "completed", "archived"]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const WorkflowRunSchema = z.object({
  runId: z.string(),
  projectRootPath: z.string(),
  projectDisplayName: z.string(),
  mainWorkspaceId: z.string(),
  mainAgentId: z.string().nullable(),
  workerWorkspaceId: z.string(),
  workerAgentId: z.string(),
  workerWorktreePath: z.string(),
  workerBranch: z.string(),
  verifierWorkspaceId: z.string(),
  verifierAgentId: z.string(),
  verifierWorktreePath: z.string(),
  verifierBranch: z.string(),
  taskTitle: z.string(),
  taskDetails: z.string(),
  verificationDetails: z.string(),
  taskRevision: z.number().int().positive(),
  status: WorkflowRunStatusSchema,
  workerProvider: z.string(),
  verifierProvider: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

export const ProjectInstallStatusSchema = z.object({
  projectRootPath: z.string(),
  installed: z.boolean(),
  hasClaudeMd: z.boolean(),
  hasBackup: z.boolean(),
  backupPath: z.string().nullable(),
  taskPathLine: z.string().nullable(),
});
export type ProjectInstallStatus = z.infer<typeof ProjectInstallStatusSchema>;

export const WikiAssetRefSchema = z.object({
  originalPath: z.string().min(1),
  archivedRelPath: z.string().min(1),
  sha256: z.string().min(1),
  description: z.string().min(1),
  fileName: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
});
export type WikiAssetRef = z.infer<typeof WikiAssetRefSchema>;

export const WikiRelationTypeSchema = z.enum([
  "extends",
  "supersedes",
  "contradicts",
  "related",
]);
export type WikiRelationType = z.infer<typeof WikiRelationTypeSchema>;

export const WikiCardRelationSchema = z.object({
  targetId: z.string().min(1),
  type: WikiRelationTypeSchema,
  note: z.string().optional(),
});
export type WikiCardRelation = z.infer<typeof WikiCardRelationSchema>;

export const WikiCardMetaSchema = z.object({
  id: z.string(),
  title: z.string(),
  project: z.string(),
  authorRole: z.enum(["worker", "verifier", "organizer", "manual"]),
  tags: z.array(z.string()),
  skillRefs: z.array(z.string()),
  effectAssets: z.array(WikiAssetRefSchema),
  evidenceAssets: z.array(WikiAssetRefSchema),
  relations: z.array(WikiCardRelationSchema).default([]),
  relatedCards: z.array(z.string()).default([]),
  mergedFrom: z.array(z.string()).default([]),
  summary: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int().positive(),
});
export type WikiCardMeta = z.infer<typeof WikiCardMetaSchema>;

export const WikiSkillMetaSchema = z.object({
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  relPath: z.string(),
  updatedAt: z.string(),
});
export type WikiSkillMeta = z.infer<typeof WikiSkillMetaSchema>;

export const WikiConceptMetaSchema = z.object({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  relPath: z.string(),
  cardIds: z.array(z.string()).default([]),
  skillRefs: z.array(z.string()).default([]),
  updatedAt: z.string(),
});
export type WikiConceptMeta = z.infer<typeof WikiConceptMetaSchema>;

export const WikiOrganizeRunStatusSchema = z.enum([
  "running",
  "committed",
  "failed",
  "conflict",
]);
export type WikiOrganizeRunStatus = z.infer<typeof WikiOrganizeRunStatusSchema>;

export const WikiOrganizeRunSchema = z.object({
  runId: z.string(),
  trigger: z.enum(["auto-count", "auto-interval", "manual"]),
  status: WikiOrganizeRunStatusSchema,
  baseVersion: z.number().int().nonnegative(),
  workspaceId: z.string().nullable(),
  agentId: z.string().nullable(),
  stagingDir: z.string(),
  candidateGroupCount: z.number().int().nonnegative(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
});
export type WikiOrganizeRun = z.infer<typeof WikiOrganizeRunSchema>;

export const WikiOverviewSchema = z.object({
  wikiRoot: z.string(),
  mcpUrl: z.string(),
  version: z.number().int().nonnegative(),
  cardCount: z.number().int().nonnegative(),
  conceptCount: z.number().int().nonnegative(),
  skillCount: z.number().int().nonnegative(),
  assetCount: z.number().int().nonnegative(),
  relationCount: z.number().int().nonnegative(),
  orphanCardCount: z.number().int().nonnegative(),
  cardsSinceLastOrganize: z.number().int().nonnegative(),
  lastOrganizedAt: z.string().nullable(),
  autoOrganizeEnabled: z.boolean(),
  autoOrganizeCardThreshold: z.number().int().positive(),
  autoOrganizeIntervalHours: z.number().positive(),
  activeOrganizeRun: WikiOrganizeRunSchema.nullable(),
  recentOrganizeRuns: z.array(WikiOrganizeRunSchema),
  mergeCandidateGroupCount: z.number().int().nonnegative(),
});
export type WikiOverview = z.infer<typeof WikiOverviewSchema>;
