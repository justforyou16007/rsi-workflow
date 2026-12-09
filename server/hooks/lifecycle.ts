import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { WikiMcpHttpHost } from "../wiki/mcp-http-server.js";
import type { WikiOrganizerService } from "../wiki/organizer.js";

function isRoleOrOrganizerTitle(title: string | null | undefined): boolean {
  const normalized = (title ?? "").trim().toLowerCase();
  return (
    normalized === "worker" ||
    normalized === "verifier" ||
    normalized === "wiki-organizer"
  );
}

export function registerLifecycleHooks(
  server: PluginServerContext,
  deps: {
    mcpHost: WikiMcpHttpHost;
    organizer: WikiOrganizerService;
    getWikiRoot: () => string;
    onCapturePaseo: (paseo: ServerPaseoApi) => void;
  },
): () => void {
  const unsubCreate = server.before("agent.create", ({ request }, ctx) => {
    deps.onCapturePaseo(ctx.paseo);

    // Do not inject MCP servers into the internal wiki-organizer session itself
    // (the organizer works directly on its isolated staging snapshot directory).
    if ((request.config.title ?? "").trim().toLowerCase() === "wiki-organizer") {
      return request;
    }

    const mcpUrl = deps.mcpHost.port > 0 ? deps.mcpHost.mcpUrl : null;
    if (!mcpUrl) {
      return request;
    }

    const nextMcpServers = {
      ...request.config.mcpServers,
      "llm-wiki": {
        type: "http" as const,
        url: mcpUrl,
        alwaysLoad: true,
      },
    } as NonNullable<typeof request.config.mcpServers>;

    // Inject `rsi-workflow` orchestration MCP ONLY into main sessions (not worker/verifier/organizer),
    // so the main session can directly launch worker+verifier and refresh task.md after confirming
    // precise task & verification goals with the human in chat.
    if (!isRoleOrOrganizerTitle(request.config.title)) {
      const headers: Record<string, string> = {};
      if (request.config.cwd) {
        headers["X-RSI-Caller-Cwd"] = encodeURIComponent(request.config.cwd);
      }
      if (request.config.provider) {
        headers["X-RSI-Caller-Provider"] = encodeURIComponent(request.config.provider);
      }
      if (request.config.model) {
        headers["X-RSI-Caller-Model"] = encodeURIComponent(request.config.model);
      }
      nextMcpServers["rsi-workflow"] = {
        type: "http" as const,
        url: deps.mcpHost.workflowMcpUrl,
        headers,
        alwaysLoad: true,
      };
    }

    return {
      ...request,
      config: {
        ...request.config,
        mcpServers: nextMcpServers,
      },
      env: {
        ...request.env,
        RSI_WIKI_ROOT: deps.getWikiRoot(),
        RSI_WIKI_MCP_URL: mcpUrl,
      },
    };
  });

  const unsubTurnEnded = server.on("agent.turn_ended", async (event, ctx) => {
    deps.onCapturePaseo(ctx.paseo);

    const outcomeError =
      event.outcome.kind === "failed"
        ? event.outcome.error.message
        : event.outcome.kind === "canceled"
          ? event.outcome.reason
          : undefined;

    try {
      const result = await deps.organizer.handleOrganizerTurnEnded(
        event.agent.id,
        event.outcome.kind,
        outcomeError,
      );
      if (result) {
        console.log(
          `[rsi-workflow] Wiki organize run ${result.runId} finished: status=${result.status} summary=${result.summary ?? result.error ?? ""}`,
        );
      }
    } catch (error) {
      console.error("[rsi-workflow] Failed to finalize wiki organize run:", error);
    }
  });

  return () => {
    unsubCreate();
    unsubTurnEnded();
  };
}
