import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkflowRun, WorkflowRunStatus } from "../../shared/types.js";
import { atomicWriteJson, withAtomicLock } from "../wiki/lock.js";

interface WorkflowsFile {
  runs: Record<string, WorkflowRun>;
}

export class WorkflowStore {
  private readonly stateDir: string;
  private readonly filePath: string;

  constructor(stateDir = path.join(os.homedir(), ".rsi-workflow")) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, "workflows.json");
  }

  private async readAllUnlocked(): Promise<WorkflowsFile> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as WorkflowsFile;
      return { runs: parsed.runs ?? {} };
    } catch {
      return { runs: {} };
    }
  }

  async saveRun(run: WorkflowRun): Promise<WorkflowRun> {
    return withAtomicLock(this.stateDir, async () => {
      const data = await this.readAllUnlocked();
      data.runs[run.runId] = run;
      await atomicWriteJson(this.filePath, data);
      return run;
    });
  }

  async getRun(runId: string): Promise<WorkflowRun | null> {
    return withAtomicLock(this.stateDir, async () => {
      const data = await this.readAllUnlocked();
      return data.runs[runId] ?? null;
    });
  }

  async listRuns(filter?: {
    projectRootPath?: string;
    workspaceId?: string;
  }): Promise<WorkflowRun[]> {
    return withAtomicLock(this.stateDir, async () => {
      const data = await this.readAllUnlocked();
      const all = Object.values(data.runs);
      const filtered = all.filter((run) => {
        if (filter?.projectRootPath && run.projectRootPath !== filter.projectRootPath) {
          return false;
        }
        if (filter?.workspaceId) {
          const matchesWorkspace =
            run.mainWorkspaceId === filter.workspaceId ||
            run.workerWorkspaceId === filter.workspaceId ||
            run.verifierWorkspaceId === filter.workspaceId;
          if (!matchesWorkspace) return false;
        }
        return true;
      });
      filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return filtered;
    });
  }

  async updateRunStatus(runId: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
    return withAtomicLock(this.stateDir, async () => {
      const data = await this.readAllUnlocked();
      const existing = data.runs[runId];
      if (!existing) {
        throw new Error(`Workflow run "${runId}" not found.`);
      }
      const updated: WorkflowRun = {
        ...existing,
        status,
        updatedAt: new Date().toISOString(),
      };
      data.runs[runId] = updated;
      await atomicWriteJson(this.filePath, data);
      return updated;
    });
  }

  async findRunByAgentId(agentId: string): Promise<WorkflowRun | null> {
    return withAtomicLock(this.stateDir, async () => {
      const data = await this.readAllUnlocked();
      for (const run of Object.values(data.runs)) {
        if (
          run.workerAgentId === agentId ||
          run.verifierAgentId === agentId ||
          run.mainAgentId === agentId
        ) {
          return run;
        }
      }
      return null;
    });
  }
}
