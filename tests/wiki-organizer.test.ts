import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WikiMcpHttpHost } from "../server/wiki/mcp-http-server.js";
import { renderCardMarkdown } from "../server/wiki/schema.js";
import { SharedWikiStore } from "../server/wiki/store.js";

describe("SharedWikiStore organize snapshot, concurrent insert preservation, and MCP tool boundary", () => {
  let tmpDir: string;
  let wikiDir: string;
  let effectFile: string;
  let evidenceFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-org-"));
    wikiDir = path.join(tmpDir, "wiki");
    effectFile = path.join(tmpDir, "shared-effect.json");
    evidenceFile = path.join(tmpDir, "shared-evidence.log");
    await writeFile(effectFile, '{"score": 0.99}\n', "utf8");
    await writeFile(evidenceFile, "PASS all checks\n", "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("detects shared-asset and shared-skill merge candidates, commits merged card, and preserves concurrent inserts", async () => {
    const store = new SharedWikiStore(wikiDir);

    const card1 = await store.insertCard({
      id: "card-alpha",
      title: "Alpha timeout fix",
      project: "proj-1",
      authorRole: "verifier",
      tags: ["timeout"],
      problem: "HTTP timeout under retry storm.",
      solution: "Apply exponential backoff with jitter.",
      skillRefs: ["retry-backoff"],
      newSkills: [
        {
          slug: "retry-backoff",
          title: "Retry with Backoff & Jitter",
          description: "Standard retry policy",
          content: "Cap retries at 5 with full jitter.",
        },
      ],
      effect: "Error rate dropped to 0.1%",
      effectFiles: [{ path: effectFile, description: "error rate json" }],
      evidence: "Replay load test passed",
      evidenceFiles: [{ path: evidenceFile, description: "replay log" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const card2 = await store.insertCard({
      id: "card-beta",
      title: "Beta retry storm fix",
      project: "proj-2",
      authorRole: "worker",
      tags: ["retry"],
      problem: "Identical retry storm in downstream service.",
      solution: "Apply exponential backoff with jitter using retry-backoff skill.",
      skillRefs: ["retry-backoff"],
      newSkills: [],
      effect: "Error rate dropped to 0.1%",
      effectFiles: [{ path: effectFile, description: "same error rate json" }],
      evidence: "Replay load test passed",
      evidenceFiles: [{ path: evidenceFile, description: "same replay log" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    // Phase 1: create isolated snapshot
    const snapshot = await store.createOrganizeSnapshot("org-test-1");
    expect(snapshot.mergeCandidates.some((g) => g.reason === "shared-asset")).toBe(true);
    expect(snapshot.mergeCandidates.some((g) => g.reason === "shared-skill")).toBe(true);
    expect(snapshot.lintHints.orphanCardIds.sort()).toEqual(["card-alpha", "card-beta"]);

    // Concurrent insert from another project while organize is running!
    const concurrentCard = await store.insertCard({
      id: "card-concurrent",
      title: "Unrelated concurrent card",
      project: "proj-3",
      authorRole: "verifier",
      tags: ["cache"],
      problem: "Cold cache spike on restart.",
      solution: "Pre-warm top 100 keys.",
      skillRefs: ["retry-backoff"],
      newSkills: [],
      effect: "Warmup under 2s",
      effectFiles: [{ path: effectFile, description: "warmup metrics" }],
      evidence: "Startup log verified",
      evidenceFiles: [{ path: evidenceFile, description: "startup log" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    // Simulate organizer merging card-alpha + card-beta into card-merged in staging directory
    await rm(path.join(snapshot.stagingDir, "cards", "card-alpha.md"));
    await rm(path.join(snapshot.stagingDir, "cards", "card-beta.md"));
    const mergedMd = renderCardMarkdown({
      meta: {
        ...card1.card,
        id: "card-merged",
        title: "Unified Retry Storm Fix",
        authorRole: "organizer",
        mergedFrom: [card1.card.id, card2.card.id],
        tags: ["timeout", "retry"],
      },
      problem: "Retry storms across proj-1 and proj-2 caused cascading HTTP timeouts.",
      solution: "Apply bounded exponential backoff with full jitter.",
      effect: "Error rate reduced to 0.1% across both services.",
      evidence: "Load test logs verified on both services.",
    });
    await writeFile(
      path.join(snapshot.stagingDir, "cards", "card-merged.md"),
      mergedMd,
      "utf8",
    );

    // Phase 3: atomic commit
    const commitRes = await store.commitOrganizeSnapshot(snapshot);
    expect(commitRes.committed).toBe(true);
    expect(commitRes.createdOrUpdatedCards).toContain("card-merged");
    expect(commitRes.removedCards.sort()).toEqual(["card-alpha", "card-beta"]);
    expect(commitRes.preservedConcurrentCards).toEqual([concurrentCard.card.id]);
    expect(commitRes.conflicts).toHaveLength(0);

    // Live wiki should now contain card-merged + card-concurrent, and NOT card-alpha/card-beta.
    const finalReg = await store.getRegistrySnapshot();
    expect(Object.keys(finalReg.cards).sort()).toEqual(["card-concurrent", "card-merged"]);
    expect(finalReg.cardsSinceLastOrganize).toBe(1);
    expect(finalReg.lastOrganizedAt).not.toBeNull();
  });

  it("rejects organize commit completely if organizer broke the 4-section card format", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.insertCard({
      id: "card-keep",
      title: "Valid card",
      project: "proj-1",
      authorRole: "verifier",
      tags: [],
      problem: "Problem A",
      solution: "Solution A",
      skillRefs: ["skill-a"],
      newSkills: [
        { slug: "skill-a", title: "Skill A", description: "desc", content: "steps" },
      ],
      effect: "Effect A",
      effectFiles: [{ path: effectFile, description: "eff" }],
      evidence: "Evidence A",
      evidenceFiles: [{ path: evidenceFile, description: "evi" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const snapshot = await store.createOrganizeSnapshot("org-bad-format");
    // Corrupt card by removing the required 4 sections
    await writeFile(
      path.join(snapshot.stagingDir, "cards", "card-keep.md"),
      "broken markdown without frontmatter",
      "utf8",
    );

    await expect(store.commitOrganizeSnapshot(snapshot)).rejects.toThrow(/missing JSON frontmatter/i);

    // Live card must remain intact
    const liveCard = await readFile(path.join(wikiDir, "cards", "card-keep.md"), "utf8");
    expect(liveCard).toContain("## 问题");
  });

  it("exposes ONLY query/ingest/read tools over MCP HTTP and NEVER exposes any organize tool", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();
    const host = new WikiMcpHttpHost(() => store);
    const mcpUrl = await host.start(0);

    try {
      const response = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(response.status).toBe(200);
      const bodyText = await response.text();
      const jsonLine =
        bodyText
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6) ?? bodyText;
      const parsed = JSON.parse(jsonLine) as {
        result: { tools: Array<{ name: string }> };
      };
      const toolNames = parsed.result.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "wiki_abort_ingest",
        "wiki_begin_ingest",
        "wiki_commit_ingest",
        "wiki_get_card",
        "wiki_get_concept",
        "wiki_get_skill",
        "wiki_list_index",
        "wiki_query",
      ]);
      expect(toolNames.some((name) => name.includes("organize"))).toBe(false);
    } finally {
      await host.stop();
    }
  });
});
