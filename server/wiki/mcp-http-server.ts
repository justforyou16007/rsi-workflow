import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { SharedWikiStore } from "./store.js";

export interface WikiMcpCallbacks {
  onCardInserted?: (info: {
    cardId: string;
    cardsSinceLastOrganize: number;
    lastOrganizedAt: string | null;
  }) => void | Promise<void>;
}

/**
 * Registers ONLY query and insert tools on an McpServer instance.
 * Organize is intentionally NEVER exposed as an external MCP tool.
 */
export function registerWikiMcpTools(
  server: McpServer,
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
): void {
  server.tool(
    "wiki_list_index",
    "读取共享 LLM Wiki 的总目录 index.md 与统计信息（跨项目共享，原子一致读取）。",
    {},
    async () => {
      const store = getStore();
      const { registry, indexMarkdown, mergeCandidates } = await store.listIndex();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                wikiRoot: store.rootDir,
                version: registry.version,
                cardCount: Object.keys(registry.cards).length,
                skillCount: Object.keys(registry.skills).length,
                assetCount: Object.keys(registry.assetHashToCards).length,
                mergeCandidateGroups: mergeCandidates.length,
                indexMarkdown,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "wiki_query",
    "按关键词、项目名、skill 名称或标签原子检索共享 LLM Wiki 卡片与阅读型 skill 文档。",
    {
      query: z.string().optional().describe("检索关键词（空格分隔多词）"),
      project: z.string().optional().describe("按所属项目名过滤"),
      skill: z.string().optional().describe("按引用的 skill slug 过滤"),
      tag: z.string().optional().describe("按标签过滤"),
      limit: z.number().int().min(1).max(100).optional().describe("返回条数上限，默认 20"),
    },
    async (args) => {
      const store = getStore();
      const result = await store.query({
        query: args.query,
        project: args.project,
        skill: args.skill,
        tag: args.tag,
        limit: args.limit,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                wikiRoot: store.rootDir,
                ...result,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "wiki_get_card",
    "读取指定卡片的完整四段式内容（问题/解决方案/效果/证据），并默认附带所引用 wiki/skills 文档正文与归档资产路径。",
    {
      cardId: z.string().min(1).describe("卡片 ID"),
      includeSkills: z
        .boolean()
        .optional()
        .default(true)
        .describe("是否一并返回卡片引用的 skill 文档正文"),
    },
    async (args) => {
      const store = getStore();
      const detail = await store.getCard(args.cardId, args.includeSkills ?? true);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                wikiRoot: store.rootDir,
                ...detail,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "wiki_get_skill",
    "读取共享 wiki/skills/<slug>/SKILL.md 阅读型文档（传 listAll=true 可列出所有可用 skills）。",
    {
      slug: z.string().optional().describe("skill slug，留空且 listAll=true 时列出全部"),
      listAll: z.boolean().optional().default(false).describe("是否列出所有已有 skills"),
    },
    async (args) => {
      const store = getStore();
      if (args.listAll || !args.slug) {
        const skills = await store.listSkills();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ wikiRoot: store.rootDir, skills }, null, 2),
            },
          ],
        };
      }
      const skill = await store.getSkill(args.slug);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ wikiRoot: store.rootDir, ...skill }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "wiki_create_skill",
    "原子创建或更新一个共享阅读型 skill 文档（存储于 wiki/skills/<slug>/SKILL.md）。",
    {
      slug: z.string().min(1).describe("skill 标识（小写字母/数字/-/_）"),
      title: z.string().min(1).describe("skill 标题"),
      description: z.string().min(1).describe("skill 适用场景一句话描述"),
      content: z.string().min(1).describe("skill 详细步骤与注意事项正文（Markdown）"),
    },
    async (args) => {
      const store = getStore();
      const meta = await store.createOrUpdateSkill({
        slug: args.slug,
        title: args.title,
        description: args.description,
        content: args.content,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ wikiRoot: store.rootDir, skill: meta }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "wiki_insert_card",
    "原子插入一张严格四段式 LLM Wiki 卡片（问题 / 解决方案[必须引用 wiki/skills，不存在时可通过 newSkills 同事务生成] / 效果[必须引用真实本机文件并自动归档] / 证据[必须引用真实本机文件并自动归档]）。",
    {
      id: z.string().optional().describe("可选自定义卡片 ID；留空则自动生成"),
      title: z.string().min(1).describe("卡片标题"),
      project: z.string().min(1).describe("所属项目名称"),
      authorRole: z
        .enum(["worker", "verifier", "manual"])
        .default("verifier")
        .describe("写入角色：worker / verifier / manual"),
      tags: z.array(z.string().min(1)).optional().default([]).describe("标签列表"),
      problem: z.string().min(1).describe("【问题】清晰描述问题背景、现象与触发条件"),
      solution: z.string().min(1).describe("【解决方案】具体处理步骤与关键决策"),
      skillRefs: z
        .array(z.string().min(1))
        .min(1)
        .describe("【解决方案引用的 skills】至少一个 wiki/skills/<slug>/SKILL.md 的 slug"),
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
        .default([])
        .describe("当 skillRefs 中某个 skill 尚不存在时，在此提供其定义，服务端会在同一原子事务中生成"),
      effect: z.string().min(1).describe("【效果】可观测的结果或指标变化"),
      effectFiles: z
        .array(
          z.object({
            path: z.string().min(1).describe("本机真实存在的文件路径"),
            description: z.string().min(1).describe("该效果文件的说明"),
          }),
        )
        .min(1)
        .describe("【效果引用的本机文件】服务端会自动校验存在性并归档到 wiki/assets/sha256/"),
      evidence: z.string().min(1).describe("【证据】测试日志、报告、截图或比对结果说明"),
      evidenceFiles: z
        .array(
          z.object({
            path: z.string().min(1).describe("本机真实存在的文件路径"),
            description: z.string().min(1).describe("该证据文件的说明"),
          }),
        )
        .min(1)
        .describe("【证据引用的本机文件】服务端会自动校验存在性并归档到 wiki/assets/sha256/"),
      relatedCards: z.array(z.string().min(1)).optional().default([]).describe("关联卡片 ID 列表"),
    },
    async (args) => {
      const store = getStore();
      const result = await store.insertCard({
        id: args.id,
        title: args.title,
        project: args.project,
        authorRole: args.authorRole,
        tags: args.tags ?? [],
        problem: args.problem,
        solution: args.solution,
        skillRefs: args.skillRefs,
        newSkills: args.newSkills ?? [],
        effect: args.effect,
        effectFiles: args.effectFiles,
        evidence: args.evidence,
        evidenceFiles: args.evidenceFiles,
        relatedCards: args.relatedCards ?? [],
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
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                wikiRoot: store.rootDir,
                card: result.card,
                createdSkills: result.createdSkills,
                cardRelPath: `cards/${result.card.id}.md`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}

export function createWikiMcpServer(
  getStore: () => SharedWikiStore,
  callbacks?: WikiMcpCallbacks,
): McpServer {
  const server = new McpServer({
    name: "llm-wiki",
    version: "0.1.0",
  });
  registerWikiMcpTools(server, getStore, callbacks);
  return server;
}

export class WikiMcpHttpHost {
  private server: Server | null = null;
  private currentPort = 0;

  constructor(
    private readonly getStore: () => SharedWikiStore,
    private readonly callbacks?: WikiMcpCallbacks,
  ) {}

  get port(): number {
    return this.currentPort;
  }

  get mcpUrl(): string {
    return `http://127.0.0.1:${this.currentPort}/mcp`;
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
          // Fallback to ephemeral localhost port if configured port is busy.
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
    await new Promise<void>((resolve) => {
      toClose.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/health") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, wikiRoot: this.getStore().rootDir }));
      return;
    }

    if (urlPath !== "/mcp") {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    // Stateless Streamable HTTP MCP transport: each request creates a fresh
    // McpServer + Transport pair so multiple agents across projects can call
    // concurrently without session contention while the underlying SharedWikiStore
    // guarantees strict cross-process file-lock atomicity.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const mcpServer = createWikiMcpServer(this.getStore, this.callbacks);

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error("[rsi-workflow] MCP HTTP request error:", error);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
            id: null,
          }),
        );
      }
    }
  }
}
