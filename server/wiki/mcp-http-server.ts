import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  handleWorkflowMcpRpcMessage,
  type WorkflowMcpDeps,
  type WorkflowMcpRequestContext,
} from "../workflow/mcp-tools.js";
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
  query: z.string().optional(),
  project: z.string().optional(),
  skill: z.string().optional(),
  tag: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const GetCardArgsSchema = z.object({
  cardId: z.string().min(1),
  includeSkills: z.boolean().optional().default(true),
});

const GetSkillArgsSchema = z.object({
  slug: z.string().optional(),
  listAll: z.boolean().optional().default(false),
});

const CreateSkillArgsSchema = z.object({
  slug: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  content: z.string().min(1),
});

const InsertCardArgsSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  project: z.string().min(1),
  authorRole: z.enum(["worker", "verifier", "manual"]).default("verifier"),
  tags: z.array(z.string().min(1)).optional().default([]),
  problem: z.string().min(1),
  solution: z.string().min(1),
  skillRefs: z.array(z.string().min(1)).min(1),
  newSkills: z
    .array(
      z.object({
        slug: z.string().min(1),
        title: z.string().min(1),
        description: z.string().min(1),
        content: z.string().min(1),
      }),
    )
    .optional()
    .default([]),
  effect: z.string().min(1),
  effectFiles: z
    .array(
      z.object({
        path: z.string().min(1),
        description: z.string().min(1),
      }),
    )
    .min(1),
  evidence: z.string().min(1),
  evidenceFiles: z
    .array(
      z.object({
        path: z.string().min(1),
        description: z.string().min(1),
      }),
    )
    .min(1),
  relatedCards: z.array(z.string().min(1)).optional().default([]),
});

/**
 * Builds the ONLY external MCP tools (query & insert).
 * Organize is intentionally NEVER exposed as an MCP tool.
 */
export function buildWikiMcpTools(
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
): McpToolDefinition[] {
  return [
    {
      name: "wiki_list_index",
      description:
        "读取共享 LLM Wiki 的总目录 index.md 与统计信息（跨项目共享，原子一致读取）。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: async () => {
        const store = getStore();
        const { registry, indexMarkdown, mergeCandidates } = await store.listIndex();
        return {
          wikiRoot: store.rootDir,
          version: registry.version,
          cardCount: Object.keys(registry.cards).length,
          skillCount: Object.keys(registry.skills).length,
          assetCount: Object.keys(registry.assetHashToCards).length,
          mergeCandidateGroups: mergeCandidates.length,
          indexMarkdown,
        };
      },
    },
    {
      name: "wiki_query",
      description:
        "按关键词、项目名、skill 名称或标签原子检索共享 LLM Wiki 卡片与阅读型 skill 文档。",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词（空格分隔多词）" },
          project: { type: "string", description: "按所属项目名过滤" },
          skill: { type: "string", description: "按引用的 skill slug 过滤" },
          tag: { type: "string", description: "按标签过滤" },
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
        const result = await store.query(args);
        return { wikiRoot: store.rootDir, ...result };
      },
    },
    {
      name: "wiki_get_card",
      description:
        "读取指定卡片的完整四段式内容（问题/解决方案/效果/证据），并默认附带所引用 wiki/skills 文档正文与归档资产路径。",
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
      name: "wiki_create_skill",
      description:
        "原子创建或更新一个共享阅读型 skill 文档（存储于 wiki/skills/<slug>/SKILL.md）。",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "skill 标识（小写字母/数字/-/_）" },
          title: { type: "string", description: "skill 标题" },
          description: { type: "string", description: "skill 适用场景一句话描述" },
          content: { type: "string", description: "skill 详细步骤与注意事项正文（Markdown）" },
        },
        required: ["slug", "title", "description", "content"],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = CreateSkillArgsSchema.parse(rawArgs);
        const store = getStore();
        const skill = await store.createOrUpdateSkill(args);
        return { wikiRoot: store.rootDir, skill };
      },
    },
    {
      name: "wiki_insert_card",
      description:
        "原子插入一张严格四段式 LLM Wiki 卡片（问题 / 解决方案[必须引用 wiki/skills，不存在时可通过 newSkills 同事务生成] / 效果[必须引用真实本机文件并自动归档] / 证据[必须引用真实本机文件并自动归档]）。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "可选自定义卡片 ID；留空则自动生成" },
          title: { type: "string", description: "卡片标题" },
          project: { type: "string", description: "所属项目名称" },
          authorRole: {
            type: "string",
            enum: ["worker", "verifier", "manual"],
            default: "verifier",
            description: "写入角色：worker / verifier / manual",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "标签列表",
          },
          problem: { type: "string", description: "【问题】清晰描述问题背景、现象与触发条件" },
          solution: { type: "string", description: "【解决方案】具体处理步骤与关键决策" },
          skillRefs: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: "【解决方案引用的 skills】至少一个 wiki/skills/<slug>/SKILL.md 的 slug",
          },
          newSkills: {
            type: "array",
            items: {
              type: "object",
              properties: {
                slug: { type: "string" },
                title: { type: "string" },
                description: { type: "string" },
                content: { type: "string" },
              },
              required: ["slug", "title", "description", "content"],
            },
            description:
              "当 skillRefs 中某个 skill 尚不存在时，在此提供其定义，服务端会在同一原子事务中生成",
          },
          effect: { type: "string", description: "【效果】可观测的结果或指标变化" },
          effectFiles: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "本机真实存在的文件路径" },
                description: { type: "string", description: "该效果文件的说明" },
              },
              required: ["path", "description"],
            },
            description: "【效果引用的本机文件】服务端会自动校验存在性并归档到 wiki/assets/sha256/",
          },
          evidence: { type: "string", description: "【证据】测试日志、报告、截图或比对结果说明" },
          evidenceFiles: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "本机真实存在的文件路径" },
                description: { type: "string", description: "该证据文件的说明" },
              },
              required: ["path", "description"],
            },
            description: "【证据引用的本机文件】服务端会自动校验存在性并归档到 wiki/assets/sha256/",
          },
          relatedCards: {
            type: "array",
            items: { type: "string" },
            description: "关联卡片 ID 列表",
          },
        },
        required: [
          "title",
          "project",
          "problem",
          "solution",
          "skillRefs",
          "effect",
          "effectFiles",
          "evidence",
          "evidenceFiles",
        ],
        additionalProperties: false,
      },
      handler: async (rawArgs) => {
        const args = InsertCardArgsSchema.parse(rawArgs);
        const store = getStore();
        const result = await store.insertCard({
          id: args.id,
          title: args.title,
          project: args.project,
          authorRole: args.authorRole,
          tags: args.tags,
          problem: args.problem,
          solution: args.solution,
          skillRefs: args.skillRefs,
          newSkills: args.newSkills,
          effect: args.effect,
          effectFiles: args.effectFiles,
          evidence: args.evidence,
          evidenceFiles: args.evidenceFiles,
          relatedCards: args.relatedCards,
          mergedFrom: [],
        });

        if (callbacks?.onCardInserted) {
          void Promise.resolve(
            callbacks.onCardInserted({
              cardId: result.card.id,
              cardsSinceLastOrganize: result.cardsSinceLastOrganize,
              lastOrganizedAt: result.lastOrganizedAt,
            }),
          ).catch((err) => {
            console.error("[rsi-workflow] onCardInserted callback failed:", err);
          });
        }

        return {
          wikiRoot: store.rootDir,
          card: result.card,
          createdSkills: result.createdSkills,
          cardRelPath: `cards/${result.card.id}.md`,
        };
      },
    },
  ];
}

/**
 * Handles a single JSON-RPC 2.0 MCP message (initialize, notifications/initialized,
 * ping, tools/list, tools/call). Zero external runtime dependencies — only Node + Zod.
 */
export async function handleWikiMcpRpcMessage(
  message: JsonRpcRequest,
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
): Promise<Record<string, unknown> | null> {
  const id = message.id ?? null;
  const method = message.method;

  // Notifications have no id and expect no JSON-RPC response body.
  if (method === "notifications/initialized" || (method?.startsWith("notifications/") && message.id === undefined)) {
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
          version: "0.0.2",
        },
      },
    };
  }

  if (method === "ping") {
    return {
      jsonrpc: "2.0",
      id,
      result: {},
    };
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
        error: {
          code: -32601,
          message: `Unknown tool: ${toolName}`,
        },
      };
    }

    try {
      const output = await tool.handler(toolArgs);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(output, null, 2),
            },
          ],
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
    error: {
      code: -32601,
      message: `Method not found: ${String(method)}`,
    },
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
