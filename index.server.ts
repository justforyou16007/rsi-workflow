import { EvolutionService } from "./server/evolution/service.js";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ServerPaseoApi } from "./server/paseo-types.js";
import {
  controlEvolution,
  getProjectInstallStatus,
  getWikiCardDetail,
  getWikiConceptDetail,
  getWikiOverview,
  installToProject,
  launchWorkflow,
  listInstalledProjects,
  listWorkflows,
  queryWikiCards,
  refreshWorkflowTask,
  triggerWikiOrganize,
  updateWorkflowStatus,
} from "./shared/rpc.js";
import { rsiSettings, rsiSettingsSchema, type RsiSettingsValues } from "./shared/settings.js";
import { registerLifecycleHooks } from "./server/hooks/lifecycle.js";
import { ProjectInstaller } from "./server/project/installer.js";
import { WorkflowStore } from "./server/state/workflow-store.js";
import { WikiMcpHttpHost } from "./server/wiki/mcp-http-server.js";
import { WikiOrganizerService } from "./server/wiki/organizer.js";
import {
  computeLintHints,
  computeMergeCandidates,
  countTotalRelations,
  SharedWikiStore,
} from "./server/wiki/store.js";
import { WorkflowOrchestrator } from "./server/workflow/orchestrator.js";

const DEFAULT_SETTINGS: RsiSettingsValues = rsiSettingsSchema.parse({});

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(rsiSettings);
  let cachedSettings: RsiSettingsValues = { ...DEFAULT_SETTINGS };
  let wikiStore = new SharedWikiStore(cachedSettings.wikiRoot);
  let latestPaseoApi: ServerPaseoApi | null = null;

  const getSettings = async (): Promise<RsiSettingsValues> => {
    const state = await settingsHandle.read();
    if (state.status === "ready") {
      cachedSettings = state.values;
    }
    return cachedSettings;
  };

  const getStore = (): SharedWikiStore => {
    const target = new SharedWikiStore(cachedSettings.wikiRoot);
    if (target.rootDir !== wikiStore.rootDir) {
      wikiStore = target;
    }
    return wikiStore;
  };

  const workflowStore = new WorkflowStore();
  const projectInstaller = new ProjectInstaller();
  const organizer = new WikiOrganizerService(getStore, getSettings);
  const orchestrator = new WorkflowOrchestrator(workflowStore, projectInstaller, getSettings);

  const mcpHost = new WikiMcpHttpHost(
    getStore,
    {
      onCardInserted: async (info) => {
        if (!latestPaseoApi) {
          return;
        }
        await organizer.maybeAutoTrigger(latestPaseoApi, info);
      },
    },
    {
      getPaseo: () => latestPaseoApi,
      orchestrator,
      workflowStore,
    },
  );

  // Boot the shared LLM Wiki directory + HTTP MCP host using persisted settings.
  const stopPeriodicScheduler = organizer.startPeriodicScheduler(() => latestPaseoApi);
  const boot = async () => {
    const current = await getSettings();
    wikiStore = new SharedWikiStore(current.wikiRoot);
    await wikiStore.init();
    await mcpHost.start(current.mcpPort);
    await organizer.reschedulePeriodicCheck();
  };
  void boot().catch((err) => {
    console.error("[rsi-workflow] Failed to initialize wiki store or MCP HTTP host:", err);
  });

  const unsubSettings = settingsHandle.subscribe(async (next) => {
    if (next.status !== "ready") return;
    const prevPort = cachedSettings.mcpPort;
    const prevWikiRoot = cachedSettings.wikiRoot;
    cachedSettings = next.values;
    if (next.values.wikiRoot !== prevWikiRoot) {
      wikiStore = new SharedWikiStore(next.values.wikiRoot);
      await wikiStore.init();
    }
    if (next.values.mcpPort !== prevPort || mcpHost.port === 0) {
      await mcpHost.start(next.values.mcpPort);
    }
    await organizer.reschedulePeriodicCheck();
  });

  const unsubLifecycle = registerLifecycleHooks(server, {
    mcpHost,
    organizer,
    getWikiRoot: () => getStore().rootDir,
    onCapturePaseo: (paseo) => {
      latestPaseoApi = paseo;
    },
  });

  const unsubCreatedCapture = server.on("agent.created", (_event, ctx) => {
    latestPaseoApi = ctx.paseo;
  });
  const unsubTurnCapture = server.on("agent.turn_started", (_event, ctx) => {
    latestPaseoApi = ctx.paseo;
  });

  // Project installation RPCs
  server.handle(getProjectInstallStatus, async ({ projectRootPath }, ctx) => {
    latestPaseoApi = ctx.paseo;
    return projectInstaller.inspectProject(projectRootPath);
  });

  server.handle(installToProject, async ({ projectRootPath }, ctx) => {
    latestPaseoApi = ctx.paseo;
    await getStore().init();
    return projectInstaller.installToProject(projectRootPath);
  });

  server.handle(listInstalledProjects, async (_input, ctx) => {
    latestPaseoApi = ctx.paseo;
    const projects = await projectInstaller.listInstalledProjects();
    return { projects };
  });

  const evolution = new EvolutionService(getSettings);
  server.handle(controlEvolution, (input, ctx) => {
    latestPaseoApi = ctx.paseo;
    return evolution.control(input, ctx.paseo);
  });

  // Workflow orchestration RPCs
  server.handle(launchWorkflow, async (input, ctx) => {
    latestPaseoApi = ctx.paseo;
    const run = await orchestrator.launchWorkflow(ctx.paseo, input);
    return { run };
  });

  server.handle(refreshWorkflowTask, async (input, ctx) => {
    latestPaseoApi = ctx.paseo;
    return orchestrator.refreshTask(ctx.paseo, input);
  });

  server.handle(listWorkflows, async (input, ctx) => {
    latestPaseoApi = ctx.paseo;
    const runs = await workflowStore.listRuns({
      projectRootPath: input.projectRootPath,
      workspaceId: input.workspaceId,
    });
    return { runs };
  });

  server.handle(updateWorkflowStatus, async ({ runId, status }, ctx) => {
    latestPaseoApi = ctx.paseo;
    const run = await workflowStore.updateRunStatus(runId, status);
    return { run };
  });

  // Shared LLM Wiki UI RPCs (note: organize is internal UI/auto-only, NEVER exposed as an MCP tool)
  server.handle(getWikiOverview, async (_input, ctx) => {
    latestPaseoApi = ctx.paseo;
    const settings = await getSettings();
    const store = getStore();
    const registry = await store.getRegistrySnapshot();
    const orgStatus = await organizer.getStatus();
    const mergeCandidates = computeMergeCandidates(registry);
    const lintHints = computeLintHints(registry);
    return {
      wikiRoot: store.rootDir,
      mcpUrl: mcpHost.port > 0 ? mcpHost.mcpUrl : `http://127.0.0.1:${settings.mcpPort}/mcp`,
      version: registry.version,
      cardCount: Object.keys(registry.cards).length,
      conceptCount: Object.keys(registry.concepts).length,
      skillCount: Object.keys(registry.skills).length,
      assetCount: Object.keys(registry.assetHashToCards).length,
      relationCount: countTotalRelations(registry),
      orphanCardCount: lintHints.orphanCardIds.length,
      cardsSinceLastOrganize: registry.cardsSinceLastOrganize,
      lastOrganizedAt: registry.lastOrganizedAt,
      autoOrganizeEnabled: settings.autoOrganizeEnabled,
      autoOrganizeCardThreshold: settings.autoOrganizeCardThreshold,
      autoOrganizeIntervalHours: settings.autoOrganizeIntervalHours,
      activeOrganizeRun: orgStatus.activeRun,
      recentOrganizeRuns: orgStatus.recentRuns,
      mergeCandidateGroupCount: mergeCandidates.length,
    };
  });

  server.handle(queryWikiCards, async (input, ctx) => {
    latestPaseoApi = ctx.paseo;
    const res = await getStore().query({
      query: input.query,
      project: input.project,
      skill: input.skill,
      limit: input.limit,
    });
    return {
      cards: res.cards,
      concepts: res.concepts,
      skills: res.skills,
    };
  });

  server.handle(getWikiCardDetail, async ({ cardId }, ctx) => {
    latestPaseoApi = ctx.paseo;
    return getStore().getCard(cardId, true);
  });

  server.handle(getWikiConceptDetail, async ({ slug }, ctx) => {
    latestPaseoApi = ctx.paseo;
    return getStore().getConcept(slug);
  });

  server.handle(triggerWikiOrganize, async ({ providerOverride }, ctx) => {
    latestPaseoApi = ctx.paseo;
    const run = await organizer.triggerOrganize(ctx.paseo, "manual", providerOverride);
    return { run };
  });

  return async () => {
    evolution.stop();
    stopPeriodicScheduler();
    unsubSettings();
    unsubLifecycle();
    unsubCreatedCapture();
    unsubTurnCapture();
    await mcpHost.stop();
  };
}
