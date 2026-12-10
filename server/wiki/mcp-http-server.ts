import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { ServerPaseoApi } from "../paseo-types.js";
import {
  handleWorkflowMcpRpcMessage,
  type WorkflowMcpDeps,
  type WorkflowMcpRequestContext,
} from "../workflow/mcp-tools.js";
import type { WikiAgentRunner } from "./agent-runner.js";
import { SharedWikiStore } from "./store.js";

export interface WikiMcpCallbacks {
  onCardInserted?: (info: {
    cardId: string;
    cardsSinceLastOrganize: number;
    lastOrganizedAt: string | null;
  }) => void | Promise<void>;
}

export interface WikiMcpRuntimeDeps {
  getPaseo?: () => ServerPaseoApi | null;
  agentRunner?: WikiAgentRunner;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const QueryArgsSchema = z.object({
  question: z.string().optional(),
  query: z.string().optional(),
  project: z.string().optional(),
  skill: z.string().optional(),
  tag: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const IngestArgsSchema = z.object({
  project: z.string().min(1, "所属项目名称不能为空"),
  authorRole: z.enum(["worker", "verifier", "manual"]).default("verifier"),
  experience: z.string().min(1, "经验描述不能为空"),
  titleHint: z.string().optional(),
  targetCardId: z.string().optional(),
  tags: z.array(z.string().min(1)).optional().default([]),
  effectFiles: z
    .array(
      z.object({
        path: z.string().min(1),
        description: z.string().min(1),
      }),
    )
    .min(1, "效果部分必须至少提供 1 个本机真实存在的文件"),
  evidenceFiles: z
    .array(
      z.object({
        path: z.string().min(1),
        description: z.string().min(1),
      }),
    )
    .min(1, "证据部分必须至少提供 1 个本机真实存在的文件"),
  externalSkillFiles: z
    .array(
      z.object({
        path: z.string().min(1),
        slug: z.string().optional(),
      }),
    )
    .optional()
    .default([]),
});

const GetCardArgsSchema = z.object({
  cardId: z.string().min(1),
  includeSkills: z.boolean().optional().default(true),
});

const GetConceptArgsSchema = z.object({
  slug: z.string().min(1),
});

const GetSkillArgsSchema = z.object({
  slug: z.string().optional(),
  listAll: z.boolean().optional().default(false),
});

/**
 * Builds external MCP tools for Shared LLM Wiki:
 * - `wiki_query`: Agent-driven Karpathy LLM Wiki query (index -> cards/concepts -> relation chains -> skills).
 * - `wiki_ingest`: Agent-driven Karpathy LLM Wiki ingest/update (summarize 4 sections + auto-create skills + build card relations + update concepts + rule-gate atomic commit).
 * - Read-only inspection tools (`wiki_list_index`, `wiki_get_card`, `wiki_get_concept`, `wiki_get_skill`).
 * Organize is intentionally NEVER exposed as an MCP tool.
 */
export function buildWikiMcpTools(
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
  runtimeDeps?: WikiMcpRuntimeDeps,
): McpToolDefinition[] {
  return [
    {
      name: "wiki_query",
      description:
        "【Agent 驱动检索】向共享 LLM Wiki 提问。后台会启动只读 Wiki 查询 Agent 阅读 index.md -> 定位相关卡片与概念页 -> 顺着卡片关系链（extends/supersedes/contradicts/related）追溯历史做法、效果、证据与对应 skills 文档，综合反馈结论。",
      inputSchema: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "自然语言问题或待解决的技术/验证场景描述（推荐填写）",
          },
          query: {
            type: "string",
            description: "question 的兼容别名",
          },
          project: { type: "string", description: "可选：当前所属项目名上下文" },
          skill: { type: "string", description: "可选：指定关联的 skill slug" },
          tag: { type: "string", description: "可选：按标签过滤" },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "回退检索时的最大条数，默认 20",
          },
        },
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = QueryArgsSchema.parse(rawArgs);
        const questionText = (args.question ?? args.query ?? "").trim();
        const paseo = runtimeDeps?.getPaseo?.() ?? null;
        const runner = runtimeDeps?.agentRunner;

        // Primary path: Agent-driven Karpathy LLM Wiki traversal inside an isolated read-only snapshot.
        if (paseo && runner && questionText) {
          const agentRes = await runner.runAgentQuery(paseo, {
            question: questionText,
            project: args.project,
          });
          return agentRes;
        }

        // Fallback when running standalone outside Paseo daemon (e.g., stdio MCP without Paseo host).
        const store = getStore();
        const fallback = await store.query({
          query: questionText,
          project: args.project,
          skill: args.skill,
          tag: args.tag,
          limit: args.limit,
        });
        return {
          mode: "direct-fallback",
          wikiRoot: store.rootDir,
          ...fallback,
        };
      },
    },
    {
      name: "wiki_ingest",
      description:
        "【Agent 驱动归档/修改】将本次实现或验证沉淀的经验交由 Wiki 写入 Agent 编译进共享 LLM Wiki：先校验并归档本机效果/证据文件到 raw/assets/sha256/，再由 Agent 总结为「问题 / 解决方案 / 效果 / 证据」四段式卡片、引用或自动生成 skills 文档、建立与已有卡片的关联关系（extends/supersedes/contradicts/related）并更新跨项目概念页，最后经规则格式闸门校验通过后原子提交。",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "所属项目名称" },
          authorRole: {
            type: "string",
            enum: ["worker", "verifier", "manual"],
            default: "verifier",
            description: "贡献角色：verifier / worker / manual",
          },
          experience: {
            type: "string",
            description:
              "完整的原始经验总结：包含遇到的问题背景、采取的方案与步骤、复用的技巧、实测效果以及验证过程（无需手写固定模板，Wiki Agent 会编译整理并建链）",
          },
          titleHint: {
            type: "string",
            description: "可选：建议的卡片标题",
          },
          targetCardId: {
            type: "string",
            description: "可选：若明确要补充或修正某张已有卡片，填写其 cardId",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "可选：建议标签列表",
          },
          effectFiles: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "本机真实存在的效果文件路径" },
                description: { type: "string", description: "该效果文件的说明" },
              },
              required: ["path", "description"],
            },
            description: "【必填】效果部分引用的本机文件列表（会自动归档至 raw/assets/sha256/）",
          },
          evidenceFiles: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "本机真实存在的证据文件路径" },
                description: { type: "string", description: "该证据文件的说明" },
              },
              required: ["path", "description"],
            },
            description: "【必填】证据部分引用的本机文件列表（会自动归档至 raw/assets/sha256/）",
          },
          externalSkillFiles: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description: "本机外部 skill 文档路径（如 SKILL.md 或自定义 markdown 文件）",
                },
                slug: {
                  type: "string",
                  description: "可选：导入后的 skill slug（留空自动根据文件名或上级目录名推断）",
                },
              },
              required: ["path"],
            },
            description:
              "【可选】将外部 skill 文件随本次卡片一并入库；规则闸门强制要求所有导入的外部 skill 必须被本次新增或更新的卡片引用，严禁单独悬空入库",
          },
        },
        required: ["project", "experience", "effectFiles", "evidenceFiles"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = IngestArgsSchema.parse(rawArgs);
        const paseo = runtimeDeps?.getPaseo?.() ?? null;
        const runner = runtimeDeps?.agentRunner;
        if (!paseo || !runner) {
          throw new Error(
            "wiki_ingest 需要运行在 Paseo 插件环境中以启动 Wiki 写入 Agent。请确保在 Paseo 会话内通过内嵌 llm-wiki MCP 调用。",
          );
        }

        const result = await runner.runAgentIngest(paseo, {
          project: args.project,
          authorRole: args.authorRole,
          experience: args.experience,
          titleHint: args.titleHint,
          targetCardId: args.targetCardId,
          tags: args.tags,
          effectFiles: args.effectFiles,
          evidenceFiles: args.evidenceFiles,
          externalSkillFiles: args.externalSkillFiles,
        });

        if (callbacks?.onCardInserted) {
          const primaryCardId =
            result.commit.createdOrUpdatedCards[0] ?? args.targetCardId ?? "ingest";
          void Promise.resolve(
            callbacks.onCardInserted({
              cardId: primaryCardId,
              cardsSinceLastOrganize: result.commit.cardsSinceLastOrganize,
              lastOrganizedAt: result.commit.lastOrganizedAt,
            }),
          ).catch((err) => {
            console.error("[rsi-workflow] onCardInserted callback failed:", err);
          });
        }

        return result;
      },
    },
    {
      name: "wiki_list_index",
      description:
        "直读共享 LLM Wiki 的总目录 index.md、概念页/卡片/Skill 统计及关系图谱概览（原子一致读取）。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: async () => {
        const store = getStore();
        const { registry, indexMarkdown, mergeCandidates, lintHints } = await store.listIndex();
        return {
          wikiRoot: store.rootDir,
          version: registry.version,
          cardCount: Object.keys(registry.cards).length,
          conceptCount: Object.keys(registry.concepts).length,
          skillCount: Object.keys(registry.skills).length,
          assetCount: Object.keys(registry.assetHashToCards).length,
          mergeCandidateGroups: mergeCandidates.length,
          orphanCards: lintHints.orphanCardIds.length,
          indexMarkdown,
        };
      },
    },
    {
      name: "wiki_get_card",
      description:
        "直读指定卡片的完整四段式原文、反向引用关系（incomingRelations）以及所引用 skills 文档正文。",
      inputSchema: {
        type: "object",
        properties: {
          cardId: { type: "string", description: "卡片 ID" },
          includeSkills: {
            type: "boolean",
            default: true,
            description: "是否一并返回卡片引用的 skill 文档正文",
          },
        },
        required: ["cardId"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = GetCardArgsSchema.parse(rawArgs);
        const store = getStore();
        const detail = await store.getCard(args.cardId, args.includeSkills ?? true);
        return { wikiRoot: store.rootDir, ...detail };
      },
    },
    {
      name: "wiki_get_concept",
      description: "直读共享 LLM Wiki 中的跨项目概念/主题综合页（concepts/<slug>.md）。",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "概念页 slug" },
        },
        required: ["slug"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = GetConceptArgsSchema.parse(rawArgs);
        const store = getStore();
        const detail = await store.getConcept(args.slug);
        return { wikiRoot: store.rootDir, ...detail };
      },
    },
    {
      name: "wiki_get_skill",
      description:
        "直读共享 wiki/skills/<slug>/SKILL.md 阅读型文档（传 listAll=true 可列出所有可用 skills）。",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "skill slug，留空且 listAll=true 时列出全部" },
          listAll: {
            type: "boolean",
            default: false,
            description: "是否列出所有已有 skills",
          },
        },
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = GetSkillArgsSchema.parse(rawArgs);
        const store = getStore();
        if (args.listAll || !args.slug) {
          const skills = await store.listSkills();
          return { wikiRoot: store.rootDir, skills };
        }
        const skill = await store.getSkill(args.slug);
        return { wikiRoot: store.rootDir, ...skill };
      },
    },
  ];
}

export async function handleWikiMcpRpcMessage(
  message: JsonRpcRequest,
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
  runtimeDeps?: WikiMcpRuntimeDeps,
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
          name: "llm-wiki",
          version: "0.0.5",
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  const tools = buildWikiMcpTools(getStore, callbacks, runtimeDeps);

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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return null;
  return JSON.parse(text);
}

function decodeHeaderValue(raw: string | string[] | undefined): string | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

export class WikiMcpHttpHost {
  private server: Server | null = null;
  private currentPort = 0;

  constructor(
    private readonly getStore: () => SharedWikiStore,
    private readonly callbacks?: WikiMcpCallbacks,
    private readonly workflowDeps?: WorkflowMcpDeps,
    private readonly wikiRuntimeDeps?: WikiMcpRuntimeDeps,
  ) {}

  get port(): number {
    return this.currentPort;
  }

  get mcpUrl(): string {
    return `http://127.0.0.1:${this.currentPort}/mcp`;
  }

  get workflowMcpUrl(): string {
    return `http://127.0.0.1:${this.currentPort}/workflow-mcp`;
  }

  async start(preferredPort: number): Promise<string> {
    if (this.server && this.currentPort === preferredPort) {
      return this.mcpUrl;
    }
    await this.stop();

    const httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" && preferredPort !== 0) {
          httpServer.listen(0, "127.0.0.1");
          return;
        }
        reject(err);
      };
      httpServer.once("error", onError);
      httpServer.once("listening", () => {
        httpServer.off("error", onError);
        resolve();
      });
      httpServer.listen(preferredPort, "127.0.0.1");
    });

    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind LLM Wiki MCP HTTP server address.");
    }
    this.server = httpServer;
    this.currentPort = addr.port;
    console.log(`[rsi-workflow] LLM Wiki MCP HTTP server listening on ${this.mcpUrl}`);
    return this.mcpUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const toClose = this.server;
    this.server = null;
    this.currentPort = 0;
    toClose.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      toClose.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/health") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          wikiRoot: this.getStore().rootDir,
          mcpUrl: this.mcpUrl,
          workflowMcpUrl: this.workflowDeps ? this.workflowMcpUrl : null,
        }),
      );
      return;
    }

    const isWikiEndpoint = urlPath === "/mcp";
    const isWorkflowEndpoint = urlPath === "/workflow-mcp" && Boolean(this.workflowDeps);
    if (!isWikiEndpoint && !isWorkflowEndpoint) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("allow", "POST");
      res.end("Method Not Allowed");
      return;
    }

    const workflowCtx: WorkflowMcpRequestContext = {
      callerCwd: decodeHeaderValue(req.headers["x-rsi-caller-cwd"]),
      callerProvider: decodeHeaderValue(req.headers["x-rsi-caller-provider"]),
      callerModel: decodeHeaderValue(req.headers["x-rsi-caller-model"]),
    };

    const dispatch = (msg: JsonRpcRequest) =>
      isWorkflowEndpoint && this.workflowDeps
        ? handleWorkflowMcpRpcMessage(msg, this.workflowDeps, workflowCtx)
        : handleWikiMcpRpcMessage(msg, this.getStore, this.callbacks, this.wikiRuntimeDeps);

    try {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object") {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON-RPC payload" },
          }),
        );
        return;
      }

      if (Array.isArray(body)) {
        const responses = (
          await Promise.all(body.map((item) => dispatch(item as JsonRpcRequest)))
        ).filter((item): item is Record<string, unknown> => item !== null);
        if (responses.length === 0) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(responses));
        return;
      }

      const reply = await dispatch(body as JsonRpcRequest);
      if (reply === null) {
        res.statusCode = 202;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    } catch (error) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    }
  }
}
