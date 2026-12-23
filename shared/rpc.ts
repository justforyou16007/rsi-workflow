import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  ProjectInstallStatusSchema,
  WikiCardMetaSchema,
  WikiConceptMetaSchema,
  WikiOrganizeRunSchema,
  WikiOverviewSchema,
  WikiSkillMetaSchema,
  WorkflowRunSchema,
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

export const controlEvolution = defineRpc({
  name: "evolution.control",
  input: z.object({
    projectRootPath: z.string(),
    action: z.enum(["status", "start", "pause", "resume", "save", "scan"]),
    branch: z.string().optional(),
    goals: z.string().optional(),
    testCommand: z.string().optional(),
  }),
  output: z.object({
    branch: z.string(),
    goals: z.string(),
    testCommand: z.string(),
    running: z.boolean(),
    activity: z.array(z.string()),
    issues: z.array(z.object({
      id: z.string(),
      title: z.string(),
      priority: z.number(),
      closed: z.boolean(),
      markdown: z.string(),
    })),
    error: z.string().optional(),
  }),
});

export const launchWorkflow = defineRpc({
  name: "workflow.launch",
  input: z.object({
    projectRootPath: z.string().min(1),
    projectDisplayName: z.string().min(1),
    mainWorkspaceId: z.string().min(1),
    mainAgentId: z.string().nullable(),
    mainProvider: z.string().nullable(),
    mainModel: z.string().nullable(),
    taskTitle: z.string().min(1),
    taskDetails: z.string().min(1),
    verificationDetails: z.string().min(1),
    workerProviderOverride: z.string().optional(),
    verifierProviderOverride: z.string().optional(),
  }),
  output: z.object({
    run: WorkflowRunSchema,
  }),
});

export const refreshWorkflowTask = defineRpc({
  name: "workflow.refresh_task",
  input: z.object({
    runId: z.string().min(1),
    taskTitle: z.string().min(1),
    taskDetails: z.string().min(1),
    verificationDetails: z.string().min(1),
    notifyAgents: z.boolean().default(true),
  }),
  output: z.object({
    run: WorkflowRunSchema,
    notifiedWorker: z.boolean(),
    notifiedVerifier: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

export const listWorkflows = defineRpc({
  name: "workflow.list",
  input: z.object({
    projectRootPath: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    runs: z.array(WorkflowRunSchema),
  }),
});

export const updateWorkflowStatus = defineRpc({
  name: "workflow.update_status",
  input: z.object({
    runId: z.string().min(1),
    status: z.enum(["running", "completed", "archived"]),
  }),
  output: z.object({
    run: WorkflowRunSchema,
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
      }),
    ),
    incomingRelations: z.array(
      z.object({
        sourceId: z.string(),
        sourceTitle: z.string(),
        type: z.enum(["extends", "supersedes", "contradicts", "related"]),
        note: z.string().optional(),
      }),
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
