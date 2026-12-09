import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SharedWikiStore } from "../server/wiki/store.js";

describe("SharedWikiStore schema validation, skill auto-generation, and asset archiving", () => {
  let tmpDir: string;
  let wikiDir: string;
  let sampleEffectFile: string;
  let sampleEvidenceFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-schema-"));
    wikiDir = path.join(tmpDir, "wiki");
    sampleEffectFile = path.join(tmpDir, "benchmark-result.json");
    sampleEvidenceFile = path.join(tmpDir, "pytest-output.log");
    await writeFile(sampleEffectFile, JSON.stringify({ latencyMs: 12 }), "utf8");
    await writeFile(sampleEvidenceFile, "12 passed in 0.42s\n", "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("rejects insert when referenced skill does not exist and newSkills is not provided", async () => {
    const store = new SharedWikiStore(wikiDir);
    await expect(
      store.insertCard({
        title: "Missing skill test",
        project: "proj-a",
        authorRole: "verifier",
        tags: ["test"],
        problem: "Query times out under load",
        solution: "Add composite index",
        skillRefs: ["postgres-indexing"],
        newSkills: [],
        effect: "p99 dropped from 800ms to 12ms",
        effectFiles: [{ path: sampleEffectFile, description: "p99 benchmark" }],
        evidence: "Full integration test suite passed",
        evidenceFiles: [{ path: sampleEvidenceFile, description: "test log" }],
        relations: [],
        relatedCards: [],
        mergedFrom: [],
      }),
    ).rejects.toThrow(/Missing referenced skill/);

    const reg = await store.getRegistrySnapshot();
    expect(Object.keys(reg.cards)).toHaveLength(0);
    expect(Object.keys(reg.skills)).toHaveLength(0);
  });

  it("rejects insert when a referenced local file does not exist and rolls back cleanly", async () => {
    const store = new SharedWikiStore(wikiDir);
    await expect(
      store.insertCard({
        title: "Missing file test",
        project: "proj-a",
        authorRole: "verifier",
        tags: [],
        problem: "Broken migration",
        solution: "Fix migration order",
        skillRefs: ["db-migration"],
        newSkills: [
          {
            slug: "db-migration",
            title: "DB Migration Checklist",
            description: "Safe zero-downtime schema migration",
            content: "Always expand first, migrate data, then contract.",
          },
        ],
        effect: "Zero downtime verified",
        effectFiles: [{ path: sampleEffectFile, description: "metrics" }],
        evidence: "Missing log file",
        evidenceFiles: [
          { path: path.join(tmpDir, "does-not-exist.log"), description: "nonexistent" },
        ],
        relations: [],
        relatedCards: [],
        mergedFrom: [],
      }),
    ).rejects.toThrow(/does not exist/);

    // Ensure neither skill nor card was left behind after rollback.
    const reg = await store.getRegistrySnapshot();
    expect(Object.keys(reg.cards)).toHaveLength(0);
    expect(Object.keys(reg.skills)).toHaveLength(0);
  });

  it("atomically generates missing skill under wiki/skills, archives local files by sha256, and indexes card", async () => {
    const store = new SharedWikiStore(wikiDir);
    const res = await store.insertCard({
      title: "Fix lock contention in queue",
      project: "order-service",
      authorRole: "verifier",
      tags: ["concurrency", "lock"],
      problem: "Multiple workers contended on a single mutex file.",
      solution: "Switch to atomic mkdir directory lock with stale-owner heartbeat.",
      skillRefs: ["atomic-file-lock"],
      newSkills: [
        {
          slug: "atomic-file-lock",
          title: "Atomic Directory File Lock",
          description: "Cross-process mutual exclusion without external lock daemons",
          content: "Use POSIX mkdir for lock acquisition and write owner.json with PID heartbeat.",
        },
      ],
      effect: "Zero race conditions across 50 concurrent processes.",
      effectFiles: [{ path: sampleEffectFile, description: "Concurrency benchmark JSON" }],
      evidence: "All 50-process stress tests passed cleanly.",
      evidenceFiles: [{ path: sampleEvidenceFile, description: "Stress test execution log" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    expect(res.createdSkills).toHaveLength(1);
    expect(res.createdSkills[0].relPath).toBe("skills/atomic-file-lock/SKILL.md");

    // Verify skill markdown file exists under wiki/skills/<slug>/SKILL.md
    const skillContent = await readFile(
      path.join(wikiDir, "skills", "atomic-file-lock", "SKILL.md"),
      "utf8",
    );
    expect(skillContent).toContain("# Atomic Directory File Lock");

    // Verify archived effect & evidence files exist inside wiki/raw/assets/sha256/
    expect(res.card.effectAssets[0].archivedRelPath).toMatch(/^raw\/assets\/sha256\//);
    const archivedEffectPath = path.join(wikiDir, res.card.effectAssets[0].archivedRelPath);
    const archivedEvidencePath = path.join(wikiDir, res.card.evidenceAssets[0].archivedRelPath);
    expect(await readFile(archivedEffectPath, "utf8")).toContain("latencyMs");
    expect(await readFile(archivedEvidencePath, "utf8")).toContain("12 passed");

    // Verify card query & getCard return skill body and all 4 sections
    const queried = await store.query({ query: "lock contention" });
    expect(queried.cards.map((c) => c.id)).toContain(res.card.id);

    const detail = await store.getCard(res.card.id, true);
    expect(detail.markdown).toContain("## 问题");
    expect(detail.markdown).toContain("## 解决方案");
    expect(detail.markdown).toContain("## 效果");
    expect(detail.markdown).toContain("## 证据");
    expect(detail.skills).toHaveLength(1);
    expect(detail.skills[0].slug).toBe("atomic-file-lock");
  });
});
