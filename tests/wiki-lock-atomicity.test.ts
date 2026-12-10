import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SharedWikiStore } from "../server/wiki/store.js";

describe("SharedWikiStore multi-project atomic concurrency", () => {
  let tmpDir: string;
  let wikiDir: string;
  let sharedEffectFile: string;
  let sharedEvidenceFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-atomic-"));
    wikiDir = path.join(tmpDir, "wiki");
    sharedEffectFile = path.join(tmpDir, "effect.txt");
    sharedEvidenceFile = path.join(tmpDir, "evidence.log");
    await writeFile(sharedEffectFile, "accuracy=0.98\n", "utf8");
    await writeFile(sharedEvidenceFile, "verify=PASS\n", "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("handles 20 concurrent inserts + queries across different projects without losing any card", async () => {
    const storeA = new SharedWikiStore(wikiDir);
    const storeB = new SharedWikiStore(wikiDir);

    // Seed the shared skill together with an initial card (no standalone dangling skill creation allowed).
    await storeA.insertCard({
      id: "card-seed",
      title: "Seed debugging card",
      project: "project-seed",
      authorRole: "verifier",
      tags: ["seed"],
      problem: "Initial seed problem",
      solution: "Apply shared debugging guide",
      skillRefs: ["shared-debug-skill"],
      newSkills: [
        {
          slug: "shared-debug-skill",
          title: "Shared Debugging Guide",
          description: "Reusable debugging checklist across projects",
          content: "Reproduce minimally, isolate state, capture deterministic logs.",
        },
      ],
      effect: "Reproducible diagnosis",
      effectFiles: [{ path: sharedEffectFile, description: "seed effect" }],
      evidence: "Seed verification passed",
      evidenceFiles: [{ path: sharedEvidenceFile, description: "seed evidence" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const tasks: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i++) {
      const store = i % 2 === 0 ? storeA : storeB;
      tasks.push(
        store.insertCard({
          title: `Concurrent Card #${i}`,
          project: `project-${i % 4}`,
          authorRole: i % 2 === 0 ? "verifier" : "worker",
          tags: ["concurrent", `batch-${i % 3}`],
          problem: `Problem statement ${i}`,
          solution: `Solution description ${i}`,
          skillRefs: ["shared-debug-skill"],
          newSkills: [],
          effect: `Measured improvement ${i}`,
          effectFiles: [{ path: sharedEffectFile, description: `effect ${i}` }],
          evidence: `Verification proof ${i}`,
          evidenceFiles: [{ path: sharedEvidenceFile, description: `evidence ${i}` }],
          relations: [],
          relatedCards: [],
          mergedFrom: [],
        }),
      );
      if (i % 3 === 0) {
        tasks.push(store.query({ query: "Concurrent" }));
      }
    }

    await Promise.all(tasks);

    const snapshot = await storeA.getRegistrySnapshot();
    expect(Object.keys(snapshot.cards)).toHaveLength(21);
    expect(snapshot.cardsSinceLastOrganize).toBe(21);
    // Shared effect and evidence files must be deduplicated by sha256 into exactly 2 unique asset hashes.
    expect(Object.keys(snapshot.assetHashToCards)).toHaveLength(2);
    for (const cardIds of Object.values(snapshot.assetHashToCards)) {
      expect(cardIds).toHaveLength(21);
    }

    const logContent = await readFile(storeA.logPath, "utf8");
    const insertLines = logContent
      .split("\n")
      .filter((line) => line.includes("] ingest | "));
    expect(insertLines).toHaveLength(21);
  });
});
