import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  handleWorkflowMcpRpcMessage,
  type WorkflowMcpDeps,
  type WorkflowMcpRequestContext,
} from "../workflow/mcp-tools.js";
import { WikiIngestTxManager } from "./ingest-tx.js";
import { SharedWikiStore } from "./store.js";

export interface WikiMcpCallbacks {
  onCardInserted?: (info: {
    cardId: string;
    cardsSinceLastOrganize: number;
    lastOrganizedAt: string | null;
  }) => void | Promise<void>;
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
  query: z.string().optional().default(""),
  project: z.string().optional(),
  skill: z.string().optional(),
  tag: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const BeginIngestArgsSchema = z.object({
  project: z.string().min(1, "所属项目名称不能为空"),
  authorRole: z.enum(["worker", "verifier", "manual"]).default("verifier"),
  titleHint: z.string().optional(),
  targetCardId: z.string().optional(),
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

const CommitIngestArgsSchema = z.object({
  txId: z.string().min(1, "txId 不能为空"),
  logTitle: z.string().optional(),
});

const AbortIngestArgsSchema = z.object({
  txId: z.string().min(1, "txId 不能为空"),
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
 * Builds external MCP tools for Shared LLM Wiki.
 *
 * All tools here are sub-100ms atomic operations executed directly by the project's
 * own subagent (never spawning hidden Paseo workspaces or waiting on long LLM turns,
 * so 60s MCP timeouts never happen and Paseo's workspace list stays completely clean).
 *
 * Organize is intentionally NEVER exposed as an MCP tool.
 */
export function buildWikiMcpTools(
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
): McpToolDefinition[] {
  const txManager = new WikiIngestTxManager(getStore);

  return [
    {
      name: "wiki_list_index",
      description:
        "【查询第 1 步】读取共享 LLM Wiki 总目录 index.md（含所有概念综合页、技能文档、项目卡片摘要及卡片关系概览，毫秒级原子一致读取）。subagent 查知识时应先读此目录，再按需读相关卡片与概念页。",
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
      name: "wiki_query",
      description:
        "【查询辅助过滤】按关键词、项目名、skill 名称或标签快速筛出候选卡片、概念页与 skills（毫秒级原子读取）。建议与 wiki_list_index 配合使用，命中后再调用 wiki_get_card / wiki_get_concept 顺着关系链追溯历史做法与效果。",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词（空格分隔多词，可留空按条件过滤）" },
          project: { type: "string", description: "可选：按所属项目名过滤" },
          skill: { type: "string", description: "可选：按引用的 skill slug 过滤" },
          tag: { type: "string", description: "可选：按标签过滤" },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "返回条数上限，默认 20",
          },
        },
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = QueryArgsSchema.parse(rawArgs);
        const store = getStore();
        const res = await store.query({
          query: args.query,
          project: args.project,
          skill: args.skill,
          tag: args.tag,
          limit: args.limit,
        });
        return {
          wikiRoot: store.rootDir,
          ...res,
        };
      },
    },
    {
      name: "wiki_get_card",
      description:
        "【查询第 2 步】读取指定卡片的完整四段式内容（问题/解决方案/效果/证据）、正向关系（relations）、反向关系（incomingRelations）以及所引用 skills 文档全文，便于顺着 extends/supersedes/contradicts/related 关系链继续追溯。",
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
      description: "读取跨项目概念/主题综合页（concepts/<slug>.md），查看某类问题的演进脉络与关联卡片。",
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
        "读取共享 wiki/skills/<slug>/SKILL.md 阅读型文档（传 listAll=true 可列出所有可用 skills）。",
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
    {
      name: "wiki_begin_ingest",
      description:
        "【写入第 1 步（毫秒级，不新建 Paseo workspace）】开启共享 LLM Wiki 原子写入事务：校验并暂存本机效果/证据文件（及可选外部 skill 文件）到隔离快照目录（此时主库丝毫未动），返回 txId 与 stagingDir 路径。随后由项目自己的 subagent 在 stagingDir 中阅读 SCHEMA.md / index.md、编写四段式卡片、建立卡片关系与概念页，最后调用 wiki_commit_ingest 提交。",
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
          titleHint: {
            type: "string",
            description: "可选：本次归档日志标题提示",
          },
          targetCardId: {
            type: "string",
            description: "可选：若明确要补充或修正某张已有卡片，填写其 cardId",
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
            description: "【必填】效果部分引用的本机文件列表（提交通过后才会正式归档到 raw/assets/sha256/）",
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
            description: "【必填】证据部分引用的本机文件列表（提交通过后才会正式归档到 raw/assets/sha256/）",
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
              "【可选】将外部 skill 文件预放入隔离目录；提交闸门强制要求所有导入的外部 skill 必须被本次新增或更新的卡片引用，严禁悬空入库",
          },
        },
        required: ["project", "effectFiles", "evidenceFiles"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = BeginIngestArgsSchema.parse(rawArgs);
        return txManager.beginIngest({
          project: args.project,
          authorRole: args.authorRole,
          titleHint: args.titleHint,
          targetCardId: args.targetCardId,
          effectFiles: args.effectFiles,
          evidenceFiles: args.evidenceFiles,
          externalSkillFiles: args.externalSkillFiles,
        });
      },
    },
    {
      name: "wiki_commit_ingest",
      description:
        "【写入第 2 步（毫秒级原子校验提交）】对 stagingDir 运行规则闸门校验（四段式完整、关系无断链、零悬空 skill/归档文件/概念页、本次效果/证据文件与外部 skill 全部被卡片引用）。若校验不通过会保留 stagingDir 并返回精准错误供 subagent 当场修正后重试；校验通过后一次性原子合入主库并清理临时目录。",
      inputSchema: {
        type: "object",
        properties: {
          txId: { type: "string", description: "wiki_begin_ingest 返回的事务 ID" },
          logTitle: { type: "string", description: "可选：写入 log.md 的简短标题" },
        },
        required: ["txId"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = CommitIngestArgsSchema.parse(rawArgs);
        const result = await txManager.commitIngest(args.txId, args.logTitle);

        if (callbacks?.onCardInserted) {
          const primaryCardId = result.commit.createdOrUpdatedCards[0] ?? args.txId;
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
      name: "wiki_abort_ingest",
      description:
        "取消一个尚未提交的写入事务并清理对应的隔离快照目录（主库不受任何影响）。",
      inputSchema: {
        type: "object",
        properties: {
          txId: { type: "string", description: "要取消的事务 ID" },
        },
        required: ["txId"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = AbortIngestArgsSchema.parse(rawArgs);
        return txManager.abortIngest(args.txId);
      },
    },
  ];
}

export async function handleWikiMcpRpcMessage(
  message: JsonRpcRequest,
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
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
          version: "0.0.10",
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  const tools = buildWikiMcpTools(getStore, callbacks);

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
        : handleWikiMcpRpcMessage(msg, this.getStore, this.callbacks);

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
