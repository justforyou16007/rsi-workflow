import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WikiMcpHttpHost } from "../server/wiki/mcp-http-server.js";
import {
  renderCardMarkdown,
  renderConceptMarkdown,
  renderSkillMarkdown,
} from "../server/wiki/schema.js";
import { SharedWikiStore } from "../server/wiki/store.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function callMcpTool(
  mcpUrl: string,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<{ isError: boolean; text: string }> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: Boolean(json.result.isError),
    text: json.result.content[0]?.text ?? "",
  };
}

describe("Subagent-driven Karpathy LLM Wiki transactions (wiki_begin_ingest -> edit -> wiki_commit_ingest + subagent query)", () => {
  let tmpDir: string;
  let wikiDir: string;
  let effectFile: string;
  let evidenceFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-subagent-"));
    wikiDir = path.join(tmpDir, "wiki");
    effectFile = path.join(tmpDir, "effect-bench.json");
    evidenceFile = path.join(tmpDir, "evidence-test.log");
    await writeFile(effectFile, JSON.stringify({ p99Ms: 18 }), "utf8");
    await writeFile(evidenceFile, "PASS: 42 tests passed\n", "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("completes full subagent ingest transaction without spawning any Paseo workspace, rejects broken link & commits cleanly on retry", async () => {
    const store = new SharedWikiStore(wikiDir);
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

    const newEffectFile = path.join(tmpDir, "effect-v2.json");
    const newEvidenceFile = path.join(tmpDir, "evidence-v2.log");
    await writeFile(newEffectFile, JSON.stringify({ p99Ms: 9 }), "utf8");
    await writeFile(newEvidenceFile, "PASS: burst circuit breaker\n", "utf8");

    const host = new WikiMcpHttpHost(() => store);
    const mcpUrl = await host.start(0);

    try {
      // 1. Subagent begins ingest transaction (fast, <100ms, live raw/assets untouched!)
      const beginRes = await callMcpTool(
        mcpUrl,
        "wiki_begin_ingest",
        {
          project: "checkout",
          authorRole: "verifier",
          titleHint: "DB pool saturation circuit breaker",
          effectFiles: [{ path: newEffectFile, description: "v2 p99 metrics" }],
          evidenceFiles: [{ path: newEvidenceFile, description: "v2 burst test log" }],
        },
        1,
      );
      expect(beginRes.isError).toBe(false);
      const tx = JSON.parse(beginRes.text) as {
        txId: string;
        stagingDir: string;
        effectAssets: Array<{ archivedRelPath: string }>;
        evidenceAssets: Array<{ archivedRelPath: string }>;
      };

      // Verify new assets are ONLY in staging, NOT yet in live raw/assets/sha256/
      expect(await exists(path.join(wikiDir, tx.effectAssets[0].archivedRelPath))).toBe(false);
      expect(await exists(path.join(wikiDir, tx.evidenceAssets[0].archivedRelPath))).toBe(false);

      // 2. Subagent creates new skill + card with a broken relation on attempt 1
      await mkdir(path.join(tx.stagingDir, "skills", "pool-circuit-breaker"), {
        recursive: true,
      });
      await writeFile(
        path.join(tx.stagingDir, "skills", "pool-circuit-breaker", "SKILL.md"),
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
          effectAssets: tx.effectAssets as never,
          evidenceAssets: tx.evidenceAssets as never,
          relations: [
            {
              targetId: "card-non-existent",
              type: "extends",
              note: "broken link on purpose",
            },
          ],
          relatedCards: ["card-non-existent"],
          mergedFrom: [],
          summary: "Pool saturation -> p99 stabilized at 9ms",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 1,
        },
        problem: "Checkout burst exhausted DB pool even with idleTimeoutMs.",
        solution: "Add circuit breaker on top of db-pool-tuning.",
        effect: "p99 stabilized at 9ms under burst load.",
        evidence: "Burst stress tests passed cleanly.",
      });
      await writeFile(path.join(tx.stagingDir, "cards", "card-pool-v2.md"), badCardMd, "utf8");

      // Commit attempt 1 fails fast and KEEPS stagingDir intact so subagent can fix in place!
      const commitFail = await callMcpTool(mcpUrl, "wiki_commit_ingest", { txId: tx.txId }, 2);
      expect(commitFail.isError).toBe(true);
      expect(commitFail.text).toContain("card-non-existent");
      expect(await exists(tx.stagingDir)).toBe(true);
      // Live raw assets still untouched!
      expect(await exists(path.join(wikiDir, tx.effectAssets[0].archivedRelPath))).toBe(false);

      // 3. Subagent fixes relation + creates cross-project concept synthesis page, then retries commit
      const fixedCard = (
        await readFile(path.join(tx.stagingDir, "cards", "card-pool-v2.md"), "utf8")
      ).replaceAll("card-non-existent", seed.card.id);
      await writeFile(path.join(tx.stagingDir, "cards", "card-pool-v2.md"), fixedCard, "utf8");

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
        path.join(tx.stagingDir, "concepts", "db-connection-resilience.md"),
        conceptMd,
        "utf8",
      );

      const commitOk = await callMcpTool(mcpUrl, "wiki_commit_ingest", { txId: tx.txId }, 3);
      expect(commitOk.isError).toBe(false);

      // Staging dir cleaned up, live assets promoted, incoming relation & concept indexed!
      expect(await exists(tx.stagingDir)).toBe(false);
      expect(await exists(path.join(wikiDir, tx.effectAssets[0].archivedRelPath))).toBe(true);
      expect(await exists(path.join(wikiDir, tx.evidenceAssets[0].archivedRelPath))).toBe(true);

      // 4. Subagent Karpathy-style query flow: wiki_list_index -> wiki_get_card -> wiki_get_concept
      const idxRes = await callMcpTool(mcpUrl, "wiki_list_index", {}, 4);
      expect(idxRes.isError).toBe(false);
      expect(idxRes.text).toContain("db-connection-resilience");
      expect(idxRes.text).toContain("extends->card-pool-v1");

      const cardRes = await callMcpTool(
        mcpUrl,
        "wiki_get_card",
        { cardId: "card-pool-v1", includeSkills: true },
        5,
      );
      expect(cardRes.isError).toBe(false);
      const cardDetail = JSON.parse(cardRes.text) as {
        incomingRelations: Array<{ sourceId: string; type: string }>;
      };
      expect(cardDetail.incomingRelations).toHaveLength(1);
      expect(cardDetail.incomingRelations[0]).toMatchObject({
        sourceId: "card-pool-v2",
        type: "extends",
      });

      const conceptRes = await callMcpTool(
        mcpUrl,
        "wiki_get_concept",
        { slug: "db-connection-resilience" },
        6,
      );
      expect(conceptRes.isError).toBe(false);
      expect(conceptRes.text).toContain("card-pool-v2");
    } finally {
      await host.stop();
    }
  });

  it("leaves ZERO files in live wiki if a subagent aborts or abandons an ingest transaction", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();
    const host = new WikiMcpHttpHost(() => store);
    const mcpUrl = await host.start(0);

    try {
      const beginRes = await callMcpTool(
        mcpUrl,
        "wiki_begin_ingest",
        {
          project: "proj-abort",
          authorRole: "worker",
          effectFiles: [{ path: effectFile, description: "eff" }],
          evidenceFiles: [{ path: evidenceFile, description: "evi" }],
        },
        10,
      );
      expect(beginRes.isError).toBe(false);
      const tx = JSON.parse(beginRes.text) as { txId: string; stagingDir: string };

      const abortRes = await callMcpTool(mcpUrl, "wiki_abort_ingest", { txId: tx.txId }, 11);
      expect(abortRes.isError).toBe(false);
      expect(await exists(tx.stagingDir)).toBe(false);
      expect(await readdir(store.rawAssetsDir)).toHaveLength(0);
    } finally {
      await host.stop();
    }
  });
});
