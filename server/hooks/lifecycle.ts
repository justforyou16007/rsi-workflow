import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { WikiMcpHttpHost } from "../wiki/mcp-http-server.js";
import type { WikiOrganizerService } from "../wiki/organizer.js";

export function registerLifecycleHooks(
  server: PluginServerContext,
  deps: {
    mcpHost: WikiMcpHttpHost;
    organizer: WikiOrganizerService;
    getWikiRoot: () => string;
  },
): () => void {
  const unsubCreate = server.before("agent.create", ({ request }) => {
    // Do not inject llm-wiki MCP into the internal wiki-organizer session itself
    // (the organizer works directly on its isolated staging snapshot directory).
    if (request.config.title === "wiki-organizer") {
      return request;
    }

    const mcpUrl = deps.mcpHost.port > 0 ? deps.mcpHost.mcpUrl : null;
    if (!mcpUrl) {
      return request;
    }

    return {
      ...request,
      config: {
        ...request.config,
        mcpServers: {
          ...request.config.mcpServers,
          "llm-wiki": {
            type: "http",
            url: mcpUrl,
            alwaysLoad: true,
          },
        },
      },
      env: {
        ...request.env,
        RSI_WIKI_ROOT: deps.getWikiRoot(),
        RSI_WIKI_MCP_URL: mcpUrl,
      },
    };
  });

  const unsubTurnEnded = server.on("agent.turn_ended", async (event) => {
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
