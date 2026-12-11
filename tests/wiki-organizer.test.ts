import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { WikiMcpHttpHost } from "../server/wiki/mcp-http-server.js";
import { WikiOrganizerService } from "../server/wiki/organizer.js";
import { renderCardMarkdown } from "../server/wiki/schema.js";
import { SharedWikiStore } from "../server/wiki/store.js";
import { rsiSettingsSchema } from "../shared/settings.js";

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

  it("reuses ONE single Paseo project/workspace/agent rooted at wikiRoot across repeated organize runs", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();
    const stateDir = path.join(tmpDir, "org-state");

    const openCalls: string[] = [];
    const createWorkspaceCalls: unknown[] = [];
    const createdAgents: Array<{ workspaceId: string; title: string; modeId?: string }> = [];
    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];

    let liveWorkspace: { id: string; workspaceDirectory: string; archivingAt: null } | null = null;
    let liveAgent: {
      id: string;
      workspaceId: string;
      title: string;
      status: "idle";
      archivedAt: null;
      currentModeId: string | null;
      labels: Record<string, string>;
    } | null = null;

    const mockPaseo = {
      workspaces: {
        list: async () => ({
          entries: liveWorkspace ? [liveWorkspace] : [],
        }),
        open: async (cwd: string) => {
          openCalls.push(cwd);
          liveWorkspace = { id: "wks_wiki_single", workspaceDirectory: cwd, archivingAt: null };
          return {
            id: liveWorkspace.id,
            setTitle: async () => ({ title: "LLM Wiki Organizer" }),
          };
        },
        create: async (opts: unknown) => {
          createWorkspaceCalls.push(opts);
          throw new Error("Should not call workspaces.create when reusing single wiki workspace!");
        },
        ref: (wsId: string) => ({
          refresh: async () => (liveWorkspace && liveWorkspace.id === wsId ? liveWorkspace : null),
          agents: {
            create: async (opts: {
              title: string;
              config?: { modeId?: string };
              labels?: Record<string, string>;
            }) => {
              createdAgents.push({
                workspaceId: wsId,
                title: opts.title,
                modeId: opts.config?.modeId,
              });
              liveAgent = {
                id: "agt_wiki_org_single",
                workspaceId: wsId,
                title: opts.title,
                status: "idle",
                archivedAt: null,
                currentModeId: opts.config?.modeId ?? "default",
                labels: opts.labels ?? {},
              };
              return { id: liveAgent.id };
            },
          },
        }),
      },
      agents: {
        list: async () => ({
          entries: liveAgent ? [{ agent: liveAgent }] : [],
        }),
        ref: (agentId: string) => ({
          refresh: async () =>
            liveAgent && liveAgent.id === agentId ? { agent: liveAgent, project: null } : null,
          send: async (prompt: string) => {
            sentPrompts.push({ agentId, prompt });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "claude" }] }),
        listModels: async () => ({ models: [{ id: "sonnet", isDefault: true }] }),
        listModes: async () => ({
          modes: [
            { id: "default", label: "Always Ask" },
            { id: "acceptEdits", label: "Accept File Edits" },
            { id: "auto", label: "Auto mode" },
          ],
        }),
      },
    } as unknown as ServerPaseoApi;

    const organizer = new WikiOrganizerService(
      () => store,
      async () => rsiSettingsSchema.parse({}),
      stateDir,
    );

    // Trigger Organize #1: opens ONE workspace at wikiRoot and creates ONE wiki-organizer agent in auto mode
    const run1 = await organizer.triggerOrganize(mockPaseo, "manual");
    expect(run1.workspaceId).toBe("wks_wiki_single");
    expect(run1.agentId).toBe("agt_wiki_org_single");
    expect(openCalls).toEqual([store.rootDir]);
    expect(createWorkspaceCalls).toHaveLength(0);
    expect(createdAgents).toEqual([
      { workspaceId: "wks_wiki_single", title: "wiki-organizer", modeId: "auto" },
    ]);
    expect(sentPrompts).toHaveLength(0);

    // Finish Run #1
    const finished1 = await organizer.handleOrganizerTurnEnded(run1.agentId!, "completed");
    expect(finished1?.status).toBe("committed");

    // Trigger Organize #2: MUST reuse the EXACT SAME workspace & agent by sending a new prompt!
    const run2 = await organizer.triggerOrganize(mockPaseo, "manual");
    expect(run2.workspaceId).toBe("wks_wiki_single");
    expect(run2.agentId).toBe("agt_wiki_org_single");
    expect(openCalls).toHaveLength(1); // Not opened again
    expect(createWorkspaceCalls).toHaveLength(0); // Never created a second workspace/project
    expect(createdAgents).toHaveLength(1); // Reused the exact same agent session
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0].agentId).toBe("agt_wiki_org_single");
    expect(sentPrompts[0].prompt).toContain(run2.stagingDir);
  });

  it("skips periodic organize when no changes occurred and counts interval relative to last organize trigger", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();
    const stateDir = path.join(tmpDir, "org-periodic-state");

    let triggerCount = 0;
    const mockPaseo = {
      workspaces: {
        list: async () => ({ entries: [] }),
        open: async (cwd: string) => ({
          id: "wks_periodic",
          workspaceDirectory: cwd,
          setTitle: async () => ({ title: "LLM Wiki Organizer" }),
        }),
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, workspaceDirectory: store.rootDir, archivingAt: null }),
          agents: {
            create: async () => {
              triggerCount += 1;
              return { id: "agt_periodic" };
            },
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "agt_periodic",
              workspaceId: "wks_periodic",
              status: "idle",
              archivedAt: null,
              currentModeId: "auto",
            },
            project: null,
          }),
          send: async () => {
            triggerCount += 1;
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "claude" }] }),
        listModels: async () => ({ models: [{ id: "sonnet", isDefault: true }] }),
      },
    } as unknown as ServerPaseoApi;

    // Very short interval (1 hour) for testing relative timing.
    const organizer = new WikiOrganizerService(
      () => store,
      async () =>
        rsiSettingsSchema.parse({
          autoOrganizeEnabled: true,
          autoOrganizeCardThreshold: 10,
          autoOrganizeIntervalHours: 1,
        }),
      stateDir,
    );

    // 1. No changes in wiki -> periodic check MUST NOT trigger organize!
    const resEmpty = await organizer.runPeriodicCheckOnce(mockPaseo);
    expect(resEmpty).toBeNull();
    expect(triggerCount).toBe(0);

    // 2. Insert 1 card (below count threshold 10)
    await store.insertCard({
      id: "card-p1",
      title: "Periodic test card 1",
      project: "proj-p",
      authorRole: "verifier",
      tags: [],
      problem: "Problem 1",
      solution: "Solution 1",
      skillRefs: ["skill-p"],
      newSkills: [{ slug: "skill-p", title: "Skill P", description: "desc", content: "body" }],
      effect: "Effect 1",
      effectFiles: [{ path: effectFile, description: "eff" }],
      evidence: "Evidence 1",
      evidenceFiles: [{ path: evidenceFile, description: "evi" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    // 3. Trigger a manual organize now -> anchors `lastTriggeredAt = now` and finishes cleanly.
    const manualRun = await organizer.triggerOrganize(mockPaseo, "manual");
    expect(triggerCount).toBe(1);
    await organizer.handleOrganizerTurnEnded(manualRun.agentId!, "completed");

    // 4. Even if we backdate `lastTriggeredAt` by 2 hours, there are 0 changes since manual organize -> MUST NOT trigger!
    const stateFile = path.join(stateDir, "organize-state.json");
    const persisted = JSON.parse(await readFile(stateFile, "utf8")) as Record<string, unknown>;
    persisted.lastTriggeredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await writeFile(stateFile, JSON.stringify(persisted, null, 2), "utf8");
    const organizerFresh1 = new WikiOrganizerService(
      () => store,
      async () =>
        rsiSettingsSchema.parse({
          autoOrganizeEnabled: true,
          autoOrganizeCardThreshold: 10,
          autoOrganizeIntervalHours: 1,
        }),
      stateDir,
    );
    expect(await organizerFresh1.runPeriodicCheckOnce(mockPaseo)).toBeNull();
    expect(triggerCount).toBe(1);

    // 5. Add a new card now. Because `lastTriggeredAt` was 2 hours ago (>= 1h) AND there is a real change,
    //    periodic check triggers!
    await store.insertCard({
      id: "card-p2",
      title: "Periodic test card 2",
      project: "proj-p",
      authorRole: "verifier",
      tags: [],
      problem: "Problem 2",
      solution: "Solution 2",
      skillRefs: ["skill-p"],
      newSkills: [],
      effect: "Effect 2",
      effectFiles: [{ path: effectFile, description: "eff" }],
      evidence: "Evidence 2",
      evidenceFiles: [{ path: evidenceFile, description: "evi" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });

    const autoRun = await organizerFresh1.runPeriodicCheckOnce(mockPaseo);
    expect(autoRun?.trigger).toBe("auto-interval");
    expect(triggerCount).toBe(2);
    await organizerFresh1.handleOrganizerTurnEnded(autoRun!.agentId!, "completed");

    // 6. Immediately add another card: elapsed since last trigger is ~0s (< 1h), so periodic check MUST NOT fire yet!
    await store.insertCard({
      id: "card-p3",
      title: "Periodic test card 3",
      project: "proj-p",
      authorRole: "verifier",
      tags: [],
      problem: "Problem 3",
      solution: "Solution 3",
      skillRefs: ["skill-p"],
      newSkills: [],
      effect: "Effect 3",
      effectFiles: [{ path: effectFile, description: "eff" }],
      evidence: "Evidence 3",
      evidenceFiles: [{ path: evidenceFile, description: "evi" }],
      relations: [],
      relatedCards: [],
      mergedFrom: [],
    });
    expect(await organizerFresh1.runPeriodicCheckOnce(mockPaseo)).toBeNull();
    expect(triggerCount).toBe(2);
  });

  it("replaces an older non-auto organizer session with a fresh auto-mode session inside the same workspace", async () => {
    const store = new SharedWikiStore(wikiDir);
    await store.init();
    const stateDir = path.join(tmpDir, "org-upgrade-mode-state");

    const archivedAgents: string[] = [];
    const createdAgents: Array<{ title: string; modeId?: string }> = [];

    const mockPaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            { id: "wks_existing", workspaceDirectory: store.rootDir, archivingAt: null },
          ],
        }),
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, workspaceDirectory: store.rootDir, archivingAt: null }),
          agents: {
            create: async (opts: { title: string; config?: { modeId?: string } }) => {
              createdAgents.push({ title: opts.title, modeId: opts.config?.modeId });
              return { id: "agt_new_auto" };
            },
          },
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agt_old_default",
                workspaceId: "wks_existing",
                title: "wiki-organizer",
                status: "idle",
                archivedAt: null,
                currentModeId: "default",
                labels: { rsiRole: "wiki-organizer" },
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          archive: async () => {
            archivedAgents.push(agentId);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "claude" }] }),
        listModels: async () => ({ models: [{ id: "sonnet", isDefault: true }] }),
        listModes: async () => ({
          modes: [
            { id: "default", label: "Always Ask" },
            { id: "acceptEdits", label: "Accept File Edits" },
            { id: "auto", label: "Auto mode" },
          ],
        }),
      },
    } as unknown as ServerPaseoApi;

    const organizer = new WikiOrganizerService(
      () => store,
      async () => rsiSettingsSchema.parse({}),
      stateDir,
    );

    const run = await organizer.triggerOrganize(mockPaseo, "manual");
    expect(archivedAgents).toEqual(["agt_old_default"]);
    expect(createdAgents).toEqual([{ title: "wiki-organizer", modeId: "auto" }]);
    expect(run.workspaceId).toBe("wks_existing");
    expect(run.agentId).toBe("agt_new_auto");
  });
});
