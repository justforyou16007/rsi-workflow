import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectInstaller } from "../server/project/installer.js";
import { WorkflowStore } from "../server/state/workflow-store.js";
import { extractTaskPathFromClaudeMd } from "../server/templates/claude-md.js";
import { WorkflowOrchestrator } from "../server/workflow/orchestrator.js";
import { rsiSettingsSchema } from "../shared/settings.js";

describe("WorkflowOrchestrator launch & synchronous dual-worktree task.md refresh", () => {
  let tmpDir: string;
  let stateDir: string;
  let projectDir: string;
  let workerDir: string;
  let verifierDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-workflow-orch-"));
    stateDir = path.join(tmpDir, "state");
    projectDir = path.join(tmpDir, "repo");
    workerDir = path.join(tmpDir, "wt-worker");
    verifierDir = path.join(tmpDir, "wt-verifier");
    await mkdir(path.join(projectDir, ".git"), { recursive: true });
    await mkdir(workerDir, { recursive: true });
    await mkdir(verifierDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("creates isolated worker & verifier sessions, writes peer-aware task.md + CLAUDE.md paths, and refreshes both synchronously", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const createdWorkspaces: Array<{ title?: string; source: unknown }> = [];
    const createdAgents: Array<{
      title?: string | null;
      provider: string;
      modeId?: string;
    }> = [];

    let wsCount = 0;
    const mockPaseo = {
      providers: {
        listModes: async () => ({
          modes: [
            { id: "default", label: "Always Ask" },
            { id: "acceptEdits", label: "Accept File Edits" },
            { id: "auto", label: "Auto mode" },
          ],
        }),
      },
      workspaces: {
        create: async (opts: { title?: string; source: unknown }) => {
          wsCount += 1;
          createdWorkspaces.push(opts);
          const isWorker = wsCount === 1;
          const wsId = isWorker ? "wks_worker01" : "wks_verifier01";
          const dir = isWorker ? workerDir : verifierDir;
          return {
            id: wsId,
            directory: dir,
            agents: {
              create: async (agentOpts: {
                title?: string | null;
                config: { provider: string; modeId?: string };
              }) => {
                createdAgents.push({
                  title: agentOpts.title,
                  provider: agentOpts.config.provider,
                  modeId: agentOpts.config.modeId,
                });
                return {
                  id: isWorker ? "agt_worker01" : "agt_verifier01",
                };
              },
            },
          };
        },
      },
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
        }),
      },
    } as unknown as PaseoApi;

    const installer = new ProjectInstaller(stateDir);
    await installer.installToProject(projectDir);
    // Simulate git worktree inheriting installed CLAUDE.md
    const baseClaude = await readFile(path.join(projectDir, "CLAUDE.md"), "utf8");
    await writeFile(path.join(workerDir, "CLAUDE.md"), baseClaude, "utf8");
    await writeFile(path.join(verifierDir, "CLAUDE.md"), baseClaude, "utf8");

    const store = new WorkflowStore(stateDir);
    const orchestrator = new WorkflowOrchestrator(
      store,
      installer,
      async () => rsiSettingsSchema.parse({}),
    );

    const run = await orchestrator.launchWorkflow(mockPaseo, {
      projectRootPath: projectDir,
      projectDisplayName: "demo-repo",
      mainWorkspaceId: "wks_main01",
      mainAgentId: "agt_main01",
      mainProvider: "claude",
      mainModel: "gemini-4-neon[1m]",
      taskTitle: "Implement atomic cache",
      taskDetails: "Add write-through cache with atomic persistence.",
      verificationDetails: "Run concurrency test with 20 parallel writers.",
    });

    expect(createdWorkspaces).toHaveLength(2);
    expect(createdAgents).toEqual([
      { title: "worker", provider: "claude/gemini-4-neon[1m]", modeId: "auto" },
      { title: "verifier", provider: "claude/gemini-4-neon[1m]", modeId: "auto" },
    ]);
    expect(run.taskRevision).toBe(1);

    // Check task.md in both worktrees
    const workerTaskV1 = await readFile(path.join(workerDir, "task.md"), "utf8");
    const verifierTaskV1 = await readFile(path.join(verifierDir, "task.md"), "utf8");
    expect(workerTaskV1).toContain("当前角色**: `worker`");
    expect(workerTaskV1).toContain("agt_verifier01");
    expect(workerTaskV1).toContain("Add write-through cache");
    expect(verifierTaskV1).toContain("当前角色**: `verifier`");
    expect(verifierTaskV1).toContain("agt_worker01");
    expect(verifierTaskV1).toContain("Run concurrency test");

    // Check CLAUDE.md task path updated in both worktrees
    const workerClaude = await readFile(path.join(workerDir, "CLAUDE.md"), "utf8");
    const verifierClaude = await readFile(path.join(verifierDir, "CLAUDE.md"), "utf8");
    expect(extractTaskPathFromClaudeMd(workerClaude)).toContain(path.join(workerDir, "task.md"));
    expect(extractTaskPathFromClaudeMd(verifierClaude)).toContain(
      path.join(verifierDir, "task.md"),
    );

    // Refresh task synchronously from main session
    const refreshRes = await orchestrator.refreshTask(mockPaseo, {
      runId: run.runId,
      taskTitle: "Implement atomic cache (v2)",
      taskDetails: "Add write-through cache with TTL and atomic persistence.",
      verificationDetails: "Run concurrency test + TTL expiry test.",
      notifyAgents: true,
    });

    expect(refreshRes.run.taskRevision).toBe(2);
    expect(refreshRes.notifiedWorker).toBe(true);
    expect(refreshRes.notifiedVerifier).toBe(true);

    const workerTaskV2 = await readFile(path.join(workerDir, "task.md"), "utf8");
    const verifierTaskV2 = await readFile(path.join(verifierDir, "task.md"), "utf8");
    expect(workerTaskV2).toContain("v2");
    expect(workerTaskV2).toContain("TTL expiry test");
    expect(verifierTaskV2).toContain("v2");
    expect(verifierTaskV2).toContain("TTL and atomic persistence");

    // Both initial kickoff (2) and refresh notification (2) messages were sent
    expect(sentMessages).toHaveLength(4);
  });
});
