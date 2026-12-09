import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { WikiAgentRunner } from "../server/wiki/agent-runner.js";
import { WikiMcpHttpHost } from "../server/wiki/mcp-http-server.js";
import {
  renderCardMarkdown,
  renderConceptMarkdown,
  renderSkillMarkdown,
} from "../server/wiki/schema.js";
import { SharedWikiStore } from "../server/wiki/store.js";
import { rsiSettingsSchema } from "../shared/settings.js";

describe("Agent-driven Karpathy LLM Wiki (wiki_ingest + wiki_query + relation graph + rule gate)", () => {
  let tmpDir: string;
  let wikiDir: string;
  let effectFile: string;
  let evidenceFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-agent-"));
    wikiDir = path.join(tmpDir, "wiki");
    effectFile = path.join(tmpDir, "effect-bench.json");
    evidenceFile = path.join(tmpDir, "evidence-test.log");
    await writeFile(effectFile, JSON.stringify({ p99Ms: 18 }), "utf8");
    await writeFile(evidenceFile, "PASS: 42 tests passed\n", "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("runs Ingest Agent with rule-gate auto-retry, establishes inter-card relations & concept page, then runs Query Agent", async () => {
    const store = new SharedWikiStore(wikiDir);
    // Seed an older card first so the Ingest Agent can link to it with `extends`.
    const seed = await store.insertCard({
      id: "card-pool-v1",
      title: "DB pool basic timeout",
      project: "billing",
      authorRole: "verifier",
      tags: ["db", "pool"],
      problem: "Connections stalled without idle timeout.",
      solution: "Configure idleTimeoutMs=30000.",
      skillRefs: ["db-pool-tuning"],
      newSkills: [
        {
          slug: "db-pool-tuning",
          title: "DB Connection Pool Tuning",
          description: "Baseline database pool sizing and timeout checklist",
          content: "Set max pool size and idle timeout.",
        },
      ],
      effect: "Idle sockets reclaimed.",
      effectFiles: [{ path: effectFile, description: "baseline metrics" }],
      evidence: "Staging soak passed.",
      evidenceFiles: [{ path: evidenceFile, description: "baseline soak log" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const archivedWorkspaces: string[] = [];
    let ingestPromptAttempt = 0;

    // Mock PaseoApi that simulates real background Query & Ingest agents operating on stagingDir.
    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agt_main",
                provider: "claude",
                model: "gemini-4-neon[1m]",
              },
            },
          ],
        }),
      },
      workspaces: {
        create: async (opts: { title?: string; source: { kind: string; path: string } }) => {
          const stagingDir = opts.source.path;
          const wsId = `wks_${Math.random().toString(16).slice(2, 8)}`;
          return {
            id: wsId,
            directory: stagingDir,
            agents: {
              create: async (agentOpts: { title?: string }) => ({
                id: `agt_${wsId}`,
                run: async (prompt: string) => {
                  if (agentOpts.title === "wiki-ingest-agent") {
                    ingestPromptAttempt += 1;

                    // Attempt 1 intentionally writes a broken relation to verify rule-gate catches & retries!
                    if (ingestPromptAttempt === 1) {
                      const effectJsonMatch = prompt.match(
                        /已归档的本机效果文件[\s\S]*?```json\n([\s\S]*?)\n```/,
                      );
                      const evidenceJsonMatch = prompt.match(
                        /已归档的本机证据文件[\s\S]*?```json\n([\s\S]*?)\n```/,
                      );
                      const effectAssets = JSON.parse(effectJsonMatch![1]);
                      const evidenceAssets = JSON.parse(evidenceJsonMatch![1]);

                      // Create a new skill document
                      await mkdir(path.join(stagingDir, "skills", "pool-circuit-breaker"), {
                        recursive: true,
                      });
                      await writeFile(
                        path.join(stagingDir, "skills", "pool-circuit-breaker", "SKILL.md"),
                        renderSkillMarkdown({
                          slug: "pool-circuit-breaker",
                          title: "Pool Circuit Breaker",
                          description: "Fail fast when DB pool saturates",
                          content: "Track wait queue length and open breaker above 80%.",
                          updatedAt: new Date().toISOString(),
                        }),
                        "utf8",
                      );

                      const badCardMd = renderCardMarkdown({
                        meta: {
                          id: "card-pool-v2",
                          title: "DB pool saturation circuit breaker",
                          project: "checkout",
                          authorRole: "verifier",
                          tags: ["db", "pool", "breaker"],
                          skillRefs: ["db-pool-tuning", "pool-circuit-breaker"],
                          effectAssets,
                          evidenceAssets,
                          relations: [
                            {
                              targetId: "card-non-existent",
                              type: "extends",
                              note: "broken link on purpose",
                            },
                          ],
                          relatedCards: ["card-non-existent"],
                          mergedFrom: [],
                          summary: "Pool saturation -> p99 stabilized at 18ms",
                          createdAt: new Date().toISOString(),
                          updatedAt: new Date().toISOString(),
                          version: 1,
                        },
                        problem: "Checkout burst exhausted DB pool even with idleTimeoutMs.",
                        solution: "Add circuit breaker on top of db-pool-tuning.",
                        effect: "p99 stabilized at 18ms under burst load.",
                        evidence: "42 stress tests passed cleanly.",
                      });
                      await writeFile(
                        path.join(stagingDir, "cards", "card-pool-v2.md"),
                        badCardMd,
                        "utf8",
                      );
                      return { status: "idle", lastMessage: "Attempt 1 wrote card." };
                    }

                    // Attempt 2: Agent receives exact rule-gate error and fixes relation + creates concept page!
                    expect(prompt).toContain("card-non-existent");
                    const rawV2 = await readFile(
                      path.join(stagingDir, "cards", "card-pool-v2.md"),
                      "utf8",
                    );
                    const fixedV2 = rawV2.replaceAll("card-non-existent", seed.card.id);
                    await writeFile(
                      path.join(stagingDir, "cards", "card-pool-v2.md"),
                      fixedV2,
                      "utf8",
                    );

                    // Create cross-project concept synthesis page
                    const conceptMd = renderConceptMarkdown({
                      meta: {
                        slug: "db-connection-resilience",
                        title: "数据库连接池稳定性演进",
                        summary: "跨 billing 与 checkout 项目的连接池超时与熔断演进总结",
                        relPath: "concepts/db-connection-resilience.md",
                        cardIds: [seed.card.id, "card-pool-v2"],
                        skillRefs: ["db-pool-tuning", "pool-circuit-breaker"],
                        updatedAt: new Date().toISOString(),
                      },
                      body: "先配置 idleTimeoutMs（card-pool-v1），在高并发突发场景叠加熔断（card-pool-v2）。",
                    });
                    await writeFile(
                      path.join(stagingDir, "concepts", "db-connection-resilience.md"),
                      conceptMd,
                      "utf8",
                    );

                    return {
                      status: "idle",
                      lastMessage:
                        "已修复关系指向 card-pool-v1，并新建概念页 db-connection-resilience。",
                    };
                  }

                  if (agentOpts.title === "wiki-query-agent") {
                    // Verify query agent has access to index.md, concepts, cards, and skills in stagingDir
                    const indexMd = await readFile(path.join(stagingDir, "index.md"), "utf8");
                    expect(indexMd).toContain("card-pool-v2");
                    expect(indexMd).toContain("db-connection-resilience");
                    expect(indexMd).toContain("extends->card-pool-v1");
                    return {
                      status: "idle",
                      lastMessage:
                        "命中概念页 db-connection-resilience 与卡片 card-pool-v2（extends card-pool-v1）。推荐使用 skills/pool-circuit-breaker/SKILL.md，实测 p99=18ms。",
                    };
                  }

                  return { status: "idle", lastMessage: "ok" };
                },
              }),
            },
          };
        },
        archive: async (wsId: string) => {
          archivedWorkspaces.push(wsId);
          return { requestId: "r", workspaceId: wsId, archivedAt: new Date().toISOString(), error: null };
        },
      },
    } as unknown as ServerPaseoApi;

    const runner = new WikiAgentRunner(
      () => store,
      async () => rsiSettingsSchema.parse({}),
    );

    const host = new WikiMcpHttpHost(
      () => store,
      undefined,
      undefined,
      { getPaseo: () => mockPaseo, agentRunner: runner },
    );
    const mcpUrl = await host.start(0);

    try {
      // 1. Call wiki_ingest via MCP HTTP
      const ingestRes = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "wiki_ingest",
            arguments: {
              project: "checkout",
              authorRole: "verifier",
              titleHint: "DB pool saturation circuit breaker",
              experience:
                "Checkout burst traffic exhausted DB pool even after idleTimeoutMs. Added circuit breaker on wait queue, p99 dropped to 18ms.",
              effectFiles: [{ path: effectFile, description: "p99 benchmark" }],
              evidenceFiles: [{ path: evidenceFile, description: "stress test log" }],
            },
          },
        }),
      });
      const ingestJson = (await ingestRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(ingestJson.result.isError).toBeUndefined();
      expect(ingestPromptAttempt).toBe(2); // Attempt 1 failed rule gate, Attempt 2 fixed & committed!

      // Verify live store has card-pool-v2, incoming relation on card-pool-v1, new skill, and concept page
      const v1Detail = await store.getCard("card-pool-v1", true);
      expect(v1Detail.incomingRelations).toHaveLength(1);
      expect(v1Detail.incomingRelations[0].sourceId).toBe("card-pool-v2");
      expect(v1Detail.incomingRelations[0].type).toBe("extends");

      const concept = await store.getConcept("db-connection-resilience");
      expect(concept.meta.cardIds).toEqual(["card-pool-v1", "card-pool-v2"]);

      // 2. Call wiki_query via MCP HTTP and verify Agent traversal result
      const queryRes = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "wiki_query",
            arguments: {
              question: "高并发下数据库连接池耗尽怎么处理，之前效果如何？",
              project: "checkout",
            },
          },
        }),
      });
      const queryJson = (await queryRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(queryJson.result.isError).toBeUndefined();
      const queryPayload = JSON.parse(queryJson.result.content[0].text) as {
        mode: string;
        answer: string;
        conceptCount: number;
      };
      expect(queryPayload.mode).toBe("agent");
      expect(queryPayload.conceptCount).toBe(1);
      expect(queryPayload.answer).toContain("card-pool-v2");
      expect(queryPayload.answer).toContain("pool-circuit-breaker");

      // Both temporary query/ingest workspaces were cleaned up & archived automatically
      expect(archivedWorkspaces).toHaveLength(2);
    } finally {
      await host.stop();
    }
  });
});
