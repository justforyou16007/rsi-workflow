import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  ProjectInstallStatusSchema,
  WikiCardMetaSchema,
  WikiConceptMetaSchema,
  WikiOrganizeRunSchema,
  WikiOverviewSchema,
  WikiSkillMetaSchema,
} from "./types.js";

export const getProjectInstallStatus = defineRpc({
  name: "project.install_status",
  input: z.object({
    projectRootPath: z.string().min(1),
  }),
  output: ProjectInstallStatusSchema,
});

export const installToProject = defineRpc({
  name: "project.install",
  input: z.object({
    projectRootPath: z.string().min(1),
  }),
  output: z.object({
    status: ProjectInstallStatusSchema,
    message: z.string(),
  }),
});

export const listInstalledProjects = defineRpc({
  name: "project.list_installed",
  input: z.object({}),
  output: z.object({
    projects: z.array(ProjectInstallStatusSchema),
  }),
});

const taskSchema = z.object({
  id: z.string(),
  family: z.enum([
    "producers",
    "schedulers",
    "consumers",
    "verifiers",
    "integration",
    "merge",
  ]),
  label: z.string(),
  base: z.string(),
  issueIds: z.array(z.string()),
  plan: z.string().optional(),
  state: z.enum([
    "queued",
    "preparing",
    "running",
    "done",
    "failed",
    "skipped",
  ]),
  started: z.number(),
  ended: z.number().optional(),
  cwd: z.string().optional(),
  agentId: z.string().optional(),
  model: z.string().optional(),
  role: z.string().optional(),
  error: z.string().optional(),
});
export type TaskNode = z.infer<typeof taskSchema>;
const tab = z.enum(["activity", "changes", "task", "evidence"]);
export type TaskTab = z.infer<typeof tab>;
export const taskDetail = defineRpc({
  name: "evolution.task",
  input: z.object({ projectRootPath: z.string(), id: z.string(), tab }),
  output: z.object({ text: z.string() }),
});

export const controlEvolution = defineRpc({
  name: "evolution.control",
  input: z.object({
    projectRootPath: z.string(),
    workspaceId: z.string().min(1).optional(),
    action: z.enum(["status", "start", "pause", "resume", "scan"]),
    branch: z.string().optional(),
    goals: z.string().optional(),
    testCommand: z.string().optional(),
  }),
  output: z.object({
    branch: z.string(),
    goals: z.string(),
    testCommand: z.string(),
    running: z.boolean(),
    resumable: z.boolean(),
    configError: z.string().optional(),
    activity: z.array(z.string()),
    tasks: z.array(taskSchema),
    stable: z.string().optional(),
    issues: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        priority: z.number(),
        closed: z.boolean(),
        markdown: z.string(),
      })
    ),
    error: z.string().optional(),
  }),
});

export const getWikiOverview = defineRpc({
  name: "wiki.overview",
  input: z.object({}),
  output: WikiOverviewSchema,
});

export const queryWikiCards = defineRpc({
  name: "wiki.query_cards",
  input: z.object({
    query: z.string().default(""),
    project: z.string().optional(),
    skill: z.string().optional(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  output: z.object({
    cards: z.array(WikiCardMetaSchema),
    concepts: z.array(WikiConceptMetaSchema),
    skills: z.array(WikiSkillMetaSchema),
  }),
});

export const getWikiCardDetail = defineRpc({
  name: "wiki.get_card_detail",
  input: z.object({
    cardId: z.string().min(1),
  }),
  output: z.object({
    meta: WikiCardMetaSchema,
    markdown: z.string(),
    skills: z.array(
      z.object({
        slug: z.string(),
        title: z.string(),
        relPath: z.string(),
        markdown: z.string(),
      })
    ),
    incomingRelations: z.array(
      z.object({
        sourceId: z.string(),
        sourceTitle: z.string(),
        type: z.enum(["extends", "supersedes", "contradicts", "related"]),
        note: z.string().optional(),
      })
    ),
  }),
});

export const getWikiConceptDetail = defineRpc({
  name: "wiki.get_concept_detail",
  input: z.object({
    slug: z.string().min(1),
  }),
  output: z.object({
    meta: WikiConceptMetaSchema,
    markdown: z.string(),
  }),
});

export const triggerWikiOrganize = defineRpc({
  name: "wiki.trigger_organize",
  input: z.object({
    providerOverride: z.string().optional(),
  }),
  output: z.object({
    run: WikiOrganizeRunSchema,
  }),
});

export const reviewRole = defineRpc({
  name: "evolution.review_role",
  input: z.object({
    projectRootPath: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    action: z.enum(["list", "open", "preview", "approve", "dismiss"]),
    id: z.string().optional(),
    draft: z.string().optional(),
    name: z.string().optional(),
    install: z.boolean().optional(),
  }),
  output: z.object({
    cards: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          markdown: z.string(),
          agentId: z.string().optional(),
          name: z.string(),
          family: z.string(),
        })
      )
      .optional(),
    agentId: z.string().optional(),
    draft: z.string().optional(),
    message: z.string().optional(),
  }),
});
