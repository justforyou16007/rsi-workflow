import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { ProjectInstaller } from "../server/project/installer.js";
import { WorkflowStore } from "../server/state/workflow-store.js";
import { WikiMcpHttpHost } from "../server/wiki/mcp-http-server.js";
import { SharedWikiStore } from "../server/wiki/store.js";
import { WorkflowOrchestrator } from "../server/workflow/orchestrator.js";
import { rsiSettingsSchema } from "../shared/settings.js";

describe("Main-session rsi-workflow MCP tools (/workflow-mcp)", () => {
  let tmpDir: string;
  let stateDir: string;
  let wikiDir: string;
  let projectDir: string;
  let workerDir: string;
  let verifierDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-wf-mcp-"));
    stateDir = path.join(tmpDir, "state");
    wikiDir = path.join(tmpDir, "wiki");
    projectDir = path.join(tmpDir, "my-repo");
    workerDir = path.join(tmpDir, "wt-worker");
    verifierDir = path.join(tmpDir, "wt-verifier");
    await mkdir(path.join(projectDir, ".git"), { recursive: true });
    await mkdir(workerDir, { recursive: true });
    await mkdir(verifierDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("lets the main session launch worker+verifier and refresh both task.md files directly via MCP", async () => {
    let wsSeq = 0;
    const sentMessages: Array<{ agentId: string; text: string }> = [];

    const mockPaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "wks_main_1",
              workspaceDirectory: projectDir,
              projectRootPath: projectDir,
              projectDisplayName: "my-repo",
              name: "my-repo",
            },
          ],
        }),
        create: async () => {
          wsSeq += 1;
          const isWorker = wsSeq === 1;
          return {
            id: isWorker ? "wks_worker_1" : "wks_verifier_1",
            directory: isWorker ? workerDir : verifierDir,
            agents: {
              create: async () => ({
                id: isWorker ? "agt_worker_1" : "agt_verifier_1",
              }),
            },
          };
        },
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agt_main_1",
                workspaceId: "wks_main_1",
                cwd: projectDir,
                title: "Main discussion",
                provider: "claude",
                model: "gemini-4-neon[1m]",
                status: "running",
                updatedAt: new Date().toISOString(),
                labels: {},
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
        }),
      },
    } as unknown as ServerPaseoApi;

    const installer = new ProjectInstaller(stateDir);
    await installer.installToProject(projectDir);
    const workflowStore = new WorkflowStore(stateDir);
    const orchestrator = new WorkflowOrchestrator(
      workflowStore,
      installer,
      async () => rsiSettingsSchema.parse({}),
    );
    const wikiStore = new SharedWikiStore(wikiDir);
    await wikiStore.init();

    const host = new WikiMcpHttpHost(() => wikiStore, undefined, {
      getPaseo: () => mockPaseo,
      orchestrator,
      workflowStore,
    });
    await host.start(0);

    const headers = {
      "content-type": "application/json",
      "x-rsi-caller-cwd": encodeURIComponent(projectDir),
      "x-rsi-caller-provider": encodeURIComponent("claude"),
      "x-rsi-caller-model": encodeURIComponent("gemini-4-neon[1m]"),
    };

    try {
      // 1. Verify /workflow-mcp exposes exactly the 3 orchestration tools
      const listRes = await fetch(host.workflowMcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listJson.result.tools.map((t) => t.name).sort()).toEqual([
        "rsi_get_workflow_status",
        "rsi_launch_workflow",
        "rsi_refresh_task",
      ]);

      // 2. Main session calls rsi_launch_workflow directly after confirming requirements with human
      const launchRes = await fetch(host.workflowMcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "rsi_launch_workflow",
            arguments: {
              taskTitle: "Add streaming parser",
              taskDetails: "Implement incremental JSONL parser with bounded memory.",
              verificationDetails: "Run unit tests and 100MB fixture memory check (<50MB RSS).",
            },
          },
        }),
      });
      const launchJson = (await launchRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(launchJson.result.isError).toBeUndefined();
      const launchPayload = JSON.parse(launchJson.result.content[0].text) as {
        ok: boolean;
        run: { runId: string; workerWorktreePath: string; taskRevision: number };
      };
      expect(launchPayload.ok).toBe(true);
      expect(launchPayload.run.workerWorktreePath).toBe(workerDir);
      expect(launchPayload.run).not.toHaveProperty("workerAgentId");
      expect((await workflowStore.getRun(launchPayload.run.runId))?.mainAgentId).toBe("agt_main_1");
      expect(launchPayload.run.taskRevision).toBe(1);

      // Verify uncommitted CLAUDE.md from project root was carried into both worktrees and updated with task.md path
      const workerClaude = await readFile(path.join(workerDir, "CLAUDE.md"), "utf8");
      expect(workerClaude).toContain(path.join(workerDir, "task.md"));
      expect(workerClaude).toContain("rsi_launch_workflow");

      // 3. Main session calls rsi_refresh_task without needing to pass runId explicitly
      const refreshRes = await fetch(host.workflowMcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "rsi_refresh_task",
            arguments: {
              taskTitle: "Add streaming parser (v2)",
              taskDetails: "Implement incremental JSONL parser supporting UTF-8 BOM.",
              verificationDetails: "Run unit tests + BOM fixture + 100MB RSS check.",
            },
          },
        }),
      });
      const refreshJson = (await refreshRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(refreshJson.result.isError).toBeUndefined();

      const verifierTaskV2 = await readFile(path.join(verifierDir, "task.md"), "utf8");
      expect(verifierTaskV2).toContain("v2");
      expect(verifierTaskV2).toContain("UTF-8 BOM");
      expect(sentMessages).toHaveLength(4);
      const status = await fetch(host.workflowMcpUrl, {
        method: "POST", headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "rsi_get_workflow_status", arguments: {} } }),
      });
      const reply = await status.json() as { result: { content: { text: string }[] } };
      const [location] = JSON.parse(reply.result.content[0].text).runs;
      expect(location).toMatchObject({ workerWorktreePath: workerDir,
        verifierWorktreePath: verifierDir, taskRevision: 2, evidenceFile: ".rsi-evidence.md" });
      expect(location).not.toHaveProperty("verifierAgentId");
      expect(sentMessages).toHaveLength(4);
      for (const dir of [workerDir, verifierDir]) {
        const task = await readFile(path.join(dir, "task.md"), "utf8");
        expect(task).not.toContain("agt_main_1");
        expect(task).toContain("禁止联系主会话");
        expect(task).toContain(".rsi-evidence.md");
      }
    } finally {
      await host.stop();
    }
  });
});
