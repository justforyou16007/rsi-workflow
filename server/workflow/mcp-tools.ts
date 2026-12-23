import type { WorkflowRun } from "../../shared/types.js";
import path from "node:path";
import { z } from "zod";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { WorkflowStore } from "../state/workflow-store.js";
import { expandHomePath } from "../wiki/lock.js";
import type { WorkflowOrchestrator } from "./orchestrator.js";

export interface WorkflowMcpRequestContext {
  callerCwd: string | null;
  callerProvider: string | null;
  callerModel: string | null;
}

export interface WorkflowMcpDeps {
  getPaseo: () => ServerPaseoApi | null;
  orchestrator: WorkflowOrchestrator;
  workflowStore: WorkflowStore;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

const LaunchWorkflowToolArgsSchema = z.object({
  taskTitle: z.string().min(1, "taskTitle 不能为空"),
  taskDetails: z.string().min(1, "taskDetails 不能为空"),
  verificationDetails: z.string().min(1, "verificationDetails 不能为空"),
  projectRootPath: z.string().optional(),
  workerProviderOverride: z.string().optional(),
  verifierProviderOverride: z.string().optional(),
});

const RefreshTaskToolArgsSchema = z.object({
  runId: z.string().optional(),
  taskTitle: z.string().min(1, "taskTitle 不能为空"),
  taskDetails: z.string().min(1, "taskDetails 不能为空"),
  verificationDetails: z.string().min(1, "verificationDetails 不能为空"),
  notifyAgents: z.boolean().optional().default(true),
});

const GetStatusToolArgsSchema = z.object({
  runId: z.string().optional(),
  projectRootPath: z.string().optional(),
});

function normalizeComparePath(raw: string): string {
  const resolved = expandHomePath(raw).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function resolveMainCallerContext(
  paseo: ServerPaseoApi,
  reqCtx: WorkflowMcpRequestContext,
  explicitProjectRoot?: string,
): Promise<{
  projectRootPath: string;
  projectDisplayName: string;
  mainWorkspaceId: string;
  mainAgentId: string | null;
  mainProvider: string | null;
  mainModel: string | null;
}> {
  const rawTarget = explicitProjectRoot?.trim() || reqCtx.callerCwd?.trim() || "";
  if (!rawTarget) {
    throw new Error(
      "无法确定当前项目目录：请传入 projectRootPath 参数，或在主会话工作区中调用。",
    );
  }
  const targetNorm = normalizeComparePath(rawTarget);

  let matchedWorkspaceId = "";
  let matchedProjectRoot = expandHomePath(rawTarget);
  let matchedProjectName = path.basename(matchedProjectRoot) || matchedProjectRoot;
  let matchedAgentId: string | null = null;
  let matchedProvider = reqCtx.callerProvider;
  let matchedModel = reqCtx.callerModel;

  // 1. Look up active workspaces to locate projectRootPath, projectDisplayName & mainWorkspaceId.
  try {
    const wsList = await paseo.workspaces.list({ page: { limit: 100 } });
    const exactDirMatch = wsList.entries.find(
      (ws) =>
        ws.workspaceDirectory &&
        normalizeComparePath(ws.workspaceDirectory) === targetNorm,
    );
    const projectRootMatch =
      exactDirMatch ??
      wsList.entries.find(
        (ws) =>
          ws.projectRootPath &&
          normalizeComparePath(ws.projectRootPath) === targetNorm,
      );
    if (projectRootMatch) {
      matchedWorkspaceId = projectRootMatch.id;
      if (projectRootMatch.projectRootPath) {
        matchedProjectRoot = expandHomePath(projectRootMatch.projectRootPath);
      }
      if (projectRootMatch.projectDisplayName) {
        matchedProjectName = projectRootMatch.projectDisplayName;
      } else if (projectRootMatch.name) {
        matchedProjectName = projectRootMatch.name;
      }
    }
  } catch {
    // Best-effort workspace lookup; fallback below.
  }

  // 2. Look up the main session agent in this workspace/cwd (excluding worker/verifier/organizer).
  try {
    const agentList = await paseo.agents.list({ page: { limit: 100 } });
    const candidates = agentList.entries
      .map((entry) => entry.agent)
      .filter((a) => {
        const title = (a.title ?? "").trim().toLowerCase();
        if (title === "worker" || title === "verifier" || title === "wiki-organizer") {
          return false;
        }
        if (a.labels?.rsiRole === "worker" || a.labels?.rsiRole === "verifier") {
          return false;
        }
        if (matchedWorkspaceId && a.workspaceId === matchedWorkspaceId) {
          return true;
        }
        return Boolean(a.cwd && normalizeComparePath(a.cwd) === targetNorm);
      })
      .sort((a, b) => {
        // Prefer currently running main session (the one calling this tool right now!), then most recently active.
        const aRunning = a.status === "running" ? 1 : 0;
        const bRunning = b.status === "running" ? 1 : 0;
        if (aRunning !== bRunning) return bRunning - aRunning;
        return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      });

    const chosen = candidates[0];
    if (chosen) {
      matchedAgentId = chosen.id;
      if (!matchedWorkspaceId && chosen.workspaceId) {
        matchedWorkspaceId = chosen.workspaceId;
      }
      if (!matchedProvider && chosen.provider) {
        matchedProvider = chosen.provider;
      }
      if (!matchedModel && chosen.model) {
        matchedModel = chosen.model;
      }
    }
  } catch {
    // Best-effort agent lookup.
  }

  return {
    projectRootPath: matchedProjectRoot,
    projectDisplayName: matchedProjectName,
    mainWorkspaceId: matchedWorkspaceId || "main-workspace",
    mainAgentId: matchedAgentId,
    mainProvider: matchedProvider,
    mainModel: matchedModel,
  };
}

// Session addresses stay in the plugin for orchestration and UI navigation.
function evidenceLocation(run: WorkflowRun) {
  return {
    runId: run.runId, taskTitle: run.taskTitle, taskRevision: run.taskRevision,
    status: run.status, updatedAt: run.updatedAt,
    workerWorktreePath: run.workerWorktreePath, workerBranch: run.workerBranch,
    verifierWorktreePath: run.verifierWorktreePath, verifierBranch: run.verifierBranch,
    evidenceFile: ".rsi-evidence.md",
  };
}

export function buildWorkflowMcpTools(
  deps: WorkflowMcpDeps,
  reqCtx: WorkflowMcpRequestContext,
): McpToolDefinition[] {
  return [
    {
      name: "rsi_launch_workflow",
      description:
        "【仅用于明确选择旧版单任务的主会话；项目演进由用户在 RSI 面板启动】自动在 Paseo 中用 git worktree 创建隔离的 worker 与 verifier 工作区和命名会话，写入双侧 task.md 与 CLAUDE.md 任务路径，并启动双方开始协作。",
      inputSchema: {
        type: "object",
        properties: {
          taskTitle: {
            type: "string",
            description: "简洁明确的任务标题",
          },
          taskDetails: {
            type: "string",
            description:
              "经用户确认的完整任务详情（背景、目标、修改范围、约束条件、预期产出物）",
          },
          verificationDetails: {
            type: "string",
            description:
              "经用户确认的精确验证目标（verifier 必须执行的独立验证步骤、命令、通过门槛及需要产出的本机效果与证据文件）",
          },
          projectRootPath: {
            type: "string",
            description: "可选；留空自动使用当前主会话所在的项目根目录",
          },
          workerProviderOverride: {
            type: "string",
            description: "可选；覆盖 worker 使用的 provider/model，留空则继承主会话",
          },
          verifierProviderOverride: {
            type: "string",
            description: "可选；覆盖 verifier 使用的 provider/model，留空则继承主会话",
          },
        },
        required: ["taskTitle", "taskDetails", "verificationDetails"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = LaunchWorkflowToolArgsSchema.parse(rawArgs);
        const paseo = deps.getPaseo();
        if (!paseo) {
          throw new Error(
            "Paseo 后端连接尚未就绪，请稍后重试或在 Paseo 前端打开一次 RSI Workflow 面板后再调用。",
          );
        }
        const caller = await resolveMainCallerContext(paseo, reqCtx, args.projectRootPath);
        const run = await deps.orchestrator.launchWorkflow(paseo, {
          projectRootPath: caller.projectRootPath,
          projectDisplayName: caller.projectDisplayName,
          mainWorkspaceId: caller.mainWorkspaceId,
          mainAgentId: caller.mainAgentId,
          mainProvider: caller.mainProvider,
          mainModel: caller.mainModel,
          taskTitle: args.taskTitle,
          taskDetails: args.taskDetails,
          verificationDetails: args.verificationDetails,
          workerProviderOverride: args.workerProviderOverride,
          verifierProviderOverride: args.verifierProviderOverride,
        });
        return {
          ok: true,
          message: `已自动创建隔离 worktree 工作区并启动 worker 与 verifier 会话（${run.runId}，Revision v${run.taskRevision}）`,
          run: evidenceLocation(run),
        };
      },
    },
    {
      name: "rsi_refresh_task",
      description:
        "【主会话修正任务或验证目标后调用】同步刷新 worker 与 verifier 两个 worktree 中的 task.md（版本号自增），并默认通知双方先重读最新版 task.md 再继续执行。",
      inputSchema: {
        type: "object",
        properties: {
          runId: {
            type: "string",
            description: "可选；留空自动选择当前项目最近一个运行中的工作流 runId",
          },
          taskTitle: {
            type: "string",
            description: "更新后的任务标题",
          },
          taskDetails: {
            type: "string",
            description: "更新后的完整任务详情（覆盖写入两侧 task.md）",
          },
          verificationDetails: {
            type: "string",
            description: "更新后的完整验证目标（覆盖写入两侧 task.md）",
          },
          notifyAgents: {
            type: "boolean",
            default: true,
            description: "是否自动向 worker 和 verifier 发送重读 task.md 的通知，默认 true",
          },
        },
        required: ["taskTitle", "taskDetails", "verificationDetails"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = RefreshTaskToolArgsSchema.parse(rawArgs);
        const paseo = deps.getPaseo();
        if (!paseo) {
          throw new Error("Paseo 后端连接尚未就绪，请稍后重试。");
        }

        let targetRunId = args.runId?.trim();
        if (!targetRunId) {
          const caller = await resolveMainCallerContext(paseo, reqCtx);
          const runs = await deps.workflowStore.listRuns({
            projectRootPath: caller.projectRootPath,
          });
          const latest = runs.find((r) => r.status === "running") ?? runs[0];
          if (!latest) {
            throw new Error(
              `当前项目 (${caller.projectRootPath}) 尚未创建任何 RSI 工作流，请先调用 rsi_launch_workflow。`,
            );
          }
          targetRunId = latest.runId;
        }

        const result = await deps.orchestrator.refreshTask(paseo, {
          runId: targetRunId,
          taskTitle: args.taskTitle,
          taskDetails: args.taskDetails,
          verificationDetails: args.verificationDetails,
          notifyAgents: args.notifyAgents ?? true,
        });

        return {
          ok: true,
          message: `已同步刷新 worker 与 verifier 两侧的 task.md 至 v${result.run.taskRevision}`,
          ...result,
          run: evidenceLocation(result.run),
        };
      },
    },
    {
      name: "rsi_get_workflow_status",
      description:
        "只读定位工作流。回答用户问题时亲自查看两个 worktree 的 task.md、.rsi-evidence.md、提交和日志，不得联系执行角色或刷新任务。状态标签不代表验收结论。",
      inputSchema: {
        type: "object",
        properties: {
          runId: {
            type: "string",
            description: "可选；指定要查询的 runId",
          },
          projectRootPath: {
            type: "string",
            description: "可选；留空自动按当前主会话所在项目过滤",
          },
        },
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = GetStatusToolArgsSchema.parse(rawArgs);
        const root = args.projectRootPath?.trim() || reqCtx.callerCwd?.trim();
        if (!root && !args.runId) throw new Error("请指定当前项目目录或 runId。");
        const runs = await deps.workflowStore.listRuns();
        return {
          runs: runs.filter(run => args.runId
            ? run.runId === args.runId.trim()
            : normalizeComparePath(run.projectRootPath) === normalizeComparePath(root!)
          ).map(evidenceLocation),
        };
      },
    },
  ];
}

export async function handleWorkflowMcpRpcMessage(
  message: JsonRpcRequest,
  deps: WorkflowMcpDeps,
  reqCtx: WorkflowMcpRequestContext,
): Promise<Record<string, unknown> | null> {
  const id = message.id ?? null;
  const method = message.method;

  if (
    method === "notifications/initialized" ||
    (method?.startsWith("notifications/") && message.id === undefined)
  ) {
    return null;
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof message.params?.protocolVersion === "string"
        ? message.params.protocolVersion
        : "2025-03-26";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "rsi-workflow",
          version: "0.1.0",
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  const tools = buildWorkflowMcpTools(deps, reqCtx);

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
    };
  }

  if (method === "tools/call") {
    const params = message.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    try {
      const output = await tool.handler(toolArgs);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}
