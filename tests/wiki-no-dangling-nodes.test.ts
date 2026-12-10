import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { WikiAgentRunner } from "../server/wiki/agent-runner.js";
import {
  renderCardMarkdown,
  renderConceptMarkdown,
  renderSkillMarkdown,
} from "../server/wiki/schema.js";
import { SharedWikiStore } from "../server/wiki/store.js";
import { rsiSettingsSchema } from "../shared/settings.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("Zero-dangling-node invariants across ingest and organize", () => {
  let tmpDir: string;
  let wikiDir: string;
  let effectA: string;
  let evidenceA: string;
  let effectB: string;
  let evidenceB: string;
  let externalSkillFile: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wiki-nodangle-"));
    wikiDir = path.join(tmpDir, "wiki");
    effectA = path.join(tmpDir, "effect-a.json");
    evidenceA = path.join(tmpDir, "evidence-a.log");
    effectB = path.join(tmpDir, "effect-b.json");
    evidenceB = path.join(tmpDir, "evidence-b.log");
    externalSkillFile = path.join(tmpDir, "custom-external-skill.md");

    await writeFile(effectA, '{"metric":"A"}\n', "utf8");
    await writeFile(evidenceA, "LOG A PASS\n", "utf8");
    await writeFile(effectB, '{"metric":"B"}\n', "utf8");
    await writeFile(evidenceB, "LOG B PASS\n", "utf8");
    await writeFile(
      externalSkillFile,
      "# External Retry Skill\n\nAlways cap backoff and add jitter.\n",
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("rejects insertCard when newSkills includes an unreferenced skill", async () => {
    const store = new SharedWikiStore(wikiDir);
    await expect(
      store.insertCard({
        id: "card-1",
        title: "Card with unused skill",
        project: "proj-a",
        authorRole: "verifier",
        tags: [],
        problem: "Problem",
        solution: "Solution",
        skillRefs: ["used-skill"],
        newSkills: [
          { slug: "used-skill", title: "Used", description: "desc", content: "body" },
          { slug: "unused-skill", title: "Unused", description: "desc", content: "body" },
        ],
        effect: "Effect",
        effectFiles: [{ path: effectA, description: "eff A" }],
        evidence: "Evidence",
        evidenceFiles: [{ path: evidenceA, description: "evi A" }],
        relations: [],
        relatedCards: [],
        mergedFrom: [],
      }),
    ).rejects.toThrow(/悬空 skill/);
  });

  it("rolls back newly archived raw assets if ingest agent fails before commit (no dangling assets left)", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();

    const failingPaseo = {
      agents: { list: async () => ({ entries: [] }) },
      providers: { listAvailable: async () => ({ providers: [] }) },
      workspaces: {
        create: async (opts: { source: { path: string } }) => ({
          id: "wks_fail",
          directory: opts.source.path,
          agents: {
            create: async () => ({
              id: "agt_fail",
              run: async () => ({
                status: "error",
                error: "Simulated model crash",
              }),
            }),
          },
        }),
        archive: async () => ({ requestId: "r", workspaceId: "wks_fail", archivedAt: null, error: null }),
      },
    } as unknown as ServerPaseoApi;

    const runner = new WikiAgentRunner(
      () => store,
      async () => rsiSettingsSchema.parse({}),
    );

    await expect(
      runner.runAgentIngest(failingPaseo, {
        project: "proj-fail",
        authorRole: "verifier",
        experience: "Some experience that crashes midway",
        effectFiles: [{ path: effectA, description: "eff A" }],
        evidenceFiles: [{ path: evidenceA, description: "evi A" }],
        externalSkillFiles: [{ path: externalSkillFile, slug: "ext-retry" }],
      }),
    ).rejects.toThrow(/Simulated model crash/);

    // Verify ZERO archived raw asset files and ZERO skills remain on disk!
    const rawFiles = await readdir(store.rawAssetsDir);
    expect(rawFiles).toHaveLength(0);
    expect(await exists(path.join(store.skillsDir, "ext-retry", "SKILL.md"))).toBe(false);
  });

  it("enforces externalSkillFiles MUST be referenced by a mutated card during wiki_ingest (rejects & auto-retries)", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();

    let attempts = 0;
    const mockPaseo = {
      agents: { list: async () => ({ entries: [] }) },
      providers: { listAvailable: async () => ({ providers: [] }) },
      workspaces: {
        create: async (opts: { source: { path: string } }) => {
          const stagingDir = opts.source.path;
          return {
            id: "wks_ext",
            directory: stagingDir,
            agents: {
              create: async () => ({
                id: "agt_ext",
                run: async (prompt: string) => {
                  attempts += 1;
                  if (attempts === 1) {
                    // External skill file should already be staged in snapshotDir/skills/ext-retry/SKILL.md
                    expect(
                      await exists(path.join(stagingDir, "skills", "ext-retry", "SKILL.md")),
                    ).toBe(true);

                    // Intentionally create another skill and forget to reference `ext-retry` in the card!
                    const effectAssets = JSON.parse(
                      prompt.match(/已归档的本机效果文件[\s\S]*?```json\n([\s\S]*?)\n```/)![1],
                    );
                    const evidenceAssets = JSON.parse(
                      prompt.match(/已归档的本机证据文件[\s\S]*?```json\n([\s\S]*?)\n```/)![1],
                    );
                    await mkdir(path.join(stagingDir, "skills", "other-skill"), {
                      recursive: true,
                    });
                    await writeFile(
                      path.join(stagingDir, "skills", "other-skill", "SKILL.md"),
                      renderSkillMarkdown({
                        slug: "other-skill",
                        title: "Other Skill",
                        description: "desc",
                        content: "steps",
                        updatedAt: new Date().toISOString(),
                      }),
                      "utf8",
                    );
                    await writeFile(
                      path.join(stagingDir, "cards", "card-ext.md"),
                      renderCardMarkdown({
                        meta: {
                          id: "card-ext",
                          title: "Forgot external skill ref",
                          project: "proj-ext",
                          authorRole: "verifier",
                          tags: [],
                          skillRefs: ["other-skill"],
                          effectAssets,
                          evidenceAssets,
                          relations: [],
                          relatedCards: [],
                          mergedFrom: [],
                          summary: "prob -> eff",
                          createdAt: new Date().toISOString(),
                          updatedAt: new Date().toISOString(),
                          version: 1,
                        },
                        problem: "Problem details",
                        solution: "Solution details",
                        effect: "Effect details",
                        evidence: "Evidence details",
                      }),
                      "utf8",
                    );
                    return { status: "idle", lastMessage: "attempt 1" };
                  }

                  // Attempt 2: receives rule-gate rejection pointing out `ext-retry`, fixes card to reference both skills.
                  expect(prompt).toContain("ext-retry");
                  const { readFile } = await import("node:fs/promises");
                  const oldCard = await readFile(
                    path.join(stagingDir, "cards", "card-ext.md"),
                    "utf8",
                  );
                  const fixedCard = oldCard.replace(
                    '"skillRefs": [\n    "other-skill"\n  ]',
                    '"skillRefs": [\n    "other-skill",\n    "ext-retry"\n  ]',
                  );
                  await writeFile(path.join(stagingDir, "cards", "card-ext.md"), fixedCard, "utf8");
                  return { status: "idle", lastMessage: "attempt 2 bound ext-retry" };
                },
              }),
            },
          };
        },
        archive: async () => ({ requestId: "r", workspaceId: "wks_ext", archivedAt: null, error: null }),
      },
    } as unknown as ServerPaseoApi;

    const runner = new WikiAgentRunner(
      () => store,
      async () => rsiSettingsSchema.parse({}),
    );

    const out = await runner.runAgentIngest(mockPaseo, {
      project: "proj-ext",
      authorRole: "verifier",
      experience: "Imported external retry skill alongside verification card.",
      effectFiles: [{ path: effectA, description: "eff A" }],
      evidenceFiles: [{ path: evidenceA, description: "evi A" }],
      externalSkillFiles: [{ path: externalSkillFile, slug: "ext-retry" }],
    });

    expect(attempts).toBe(2);
    expect(out.importedSkillSlugs).toEqual(["ext-retry"]);
    const reg = await store.getRegistrySnapshot();
    expect(reg.cards["card-ext"].skillRefs).toContain("ext-retry");
    expect(reg.skills["ext-retry"]).toBeDefined();
  });

  it("blocks organize commit if merging cards drops an archived asset, leaves an unreferenced skill, or leaves an empty concept page", async () => {
    const store = new SharedWikiStore(wikiDir);
    const c1 = await store.insertCard({
      id: "card-a",
      title: "Card A",
      project: "proj-1",
      authorRole: "verifier",
      tags: [],
      problem: "Problem A",
      solution: "Solution A",
      skillRefs: ["skill-old-a"],
      newSkills: [
        { slug: "skill-old-a", title: "Skill A", description: "desc", content: "steps A" },
      ],
      effect: "Effect A",
      effectFiles: [{ path: effectA, description: "eff A" }],
      evidence: "Evidence A",
      evidenceFiles: [{ path: evidenceA, description: "evi A" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const c2 = await store.insertCard({
      id: "card-b",
      title: "Card B",
      project: "proj-2",
      authorRole: "verifier",
      tags: [],
      problem: "Problem B",
      solution: "Solution B",
      skillRefs: ["skill-old-b"],
      newSkills: [
        { slug: "skill-old-b", title: "Skill B", description: "desc", content: "steps B" },
      ],
      effect: "Effect B",
      effectFiles: [{ path: effectB, description: "eff B" }],
      evidence: "Evidence B",
      evidenceFiles: [{ path: evidenceB, description: "evi B" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const snap = await store.createOrganizeSnapshot("org-dangling-checks");

    // Case 1: Merge card-a & card-b into card-ab BUT drop card-b's archived assets -> MUST REJECT
    await rm(path.join(snap.stagingDir, "cards", "card-a.md"));
    await rm(path.join(snap.stagingDir, "cards", "card-b.md"));
    await writeFile(
      path.join(snap.stagingDir, "cards", "card-ab.md"),
      renderCardMarkdown({
        meta: {
          ...c1.card,
          id: "card-ab",
          title: "Merged AB",
          skillRefs: ["skill-old-a"],
          mergedFrom: ["card-a", "card-b"],
        },
        problem: "Merged problem",
        solution: "Merged solution",
        effect: "Merged effect",
        evidence: "Merged evidence",
      }),
      "utf8",
    );
    await expect(store.commitOrganizeSnapshot(snap)).rejects.toThrow(/失去所有卡片引用/);

    // Case 2: Keep ALL assets from both cards, but forget to remove unreferenced `skill-old-b` -> MUST REJECT
    await writeFile(
      path.join(snap.stagingDir, "cards", "card-ab.md"),
      renderCardMarkdown({
        meta: {
          ...c1.card,
          id: "card-ab",
          title: "Merged AB",
          skillRefs: ["skill-old-a"],
          effectAssets: [...c1.card.effectAssets, ...c2.card.effectAssets],
          evidenceAssets: [...c1.card.evidenceAssets, ...c2.card.evidenceAssets],
          mergedFrom: ["card-a", "card-b"],
        },
        problem: "Merged problem",
        solution: "Merged solution",
        effect: "Merged effect",
        evidence: "Merged evidence",
      }),
      "utf8",
    );
    await expect(store.commitOrganizeSnapshot(snap)).rejects.toThrow(/悬空 skill.*skill-old-b/);

    // Case 3: Remove unused `skill-old-b`, but add an empty concept page with cardIds=[] -> MUST REJECT
    await rm(path.join(snap.stagingDir, "skills", "skill-old-b"), {
      recursive: true,
      force: true,
    });
    await writeFile(
      path.join(snap.stagingDir, "concepts", "empty-concept.md"),
      renderConceptMarkdown({
        meta: {
          slug: "empty-concept",
          title: "Empty Concept",
          summary: "No cards attached",
          relPath: "concepts/empty-concept.md",
          cardIds: [],
          skillRefs: ["skill-old-a"],
          updatedAt: new Date().toISOString(),
        },
        body: "Empty body",
      }),
      "utf8",
    );
    await expect(store.commitOrganizeSnapshot(snap)).rejects.toThrow(/悬空概念页/);

    // Case 4: Bind concept page to `card-ab` -> MUST COMMIT cleanly AND delete `skill-old-b` from live disk!
    await writeFile(
      path.join(snap.stagingDir, "concepts", "empty-concept.md"),
      renderConceptMarkdown({
        meta: {
          slug: "empty-concept",
          title: "Valid Concept",
          summary: "Now linked to card-ab",
          relPath: "concepts/empty-concept.md",
          cardIds: ["card-ab"],
          skillRefs: ["skill-old-a"],
          updatedAt: new Date().toISOString(),
        },
        body: "Synthesizes card-ab.",
      }),
      "utf8",
    );
    const res = await store.commitOrganizeSnapshot(snap);
    expect(res.committed).toBe(true);
    expect(res.removedSkills).toEqual(["skill-old-b"]);
    expect(await exists(path.join(wikiDir, "skills", "skill-old-b"))).toBe(false);
    const finalReg = await store.getRegistrySnapshot();
    expect(Object.keys(finalReg.skills)).toEqual(["skill-old-a"]);
  });
});
