import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EvolutionService } from "../server/evolution/service.js";
import { parseGoals } from "../server/evolution/actors.js";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { rsiSettingsSchema } from "../shared/settings.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("项目演进", () => {
  it("validates priority and unique goal ids", () => {
    expect(
      parseGoals("## G001 [P2] 性能\n## G002 [P0] 正确性").get("G002")
    ).toBe(0);
    expect(() => parseGoals("## G001 [P9] 无效")).toThrow();
    expect(() => parseGoals("## G001 [P0] 一\n## G001 [P2] 二")).toThrow();
  });
  it.each([
    "audit",
    "gap",
    "exhausted",
    "failed",
    "restart",
    "two rounds",
    "no gain",
    "no candidate",
    "paused",
  ] as const)(
    "dual graph: %s",
    async (scenario) => {
      const dir = mkdtempSync(join(tmpdir(), "evo-"));
      const root = join(dir, "repo");
      mkdirSync(root);
      git(root, "init", "-b", "main");
      git(root, "config", "user.email", "test@example.com");
      git(root, "config", "user.name", "Test");
      writeFileSync(join(root, "rate"), "0");
      git(root, "add", "rate");
      git(root, "commit", "-m", "base");
      git(root, "branch", "stable");
      const base = git(root, "rev-parse", "HEAD");
      const log = join(dir, "calls");
      const goals = "## G001 [P0] 提升吞吐量";
      const cfg = {
        branch: "stable",
        solverCount: 2,
        verifierCount: 2,
        validationRunsPerRound: scenario === "exhausted" ? 1 : 2,
        testCommand: `echo full >> '${log}'; git rev-parse HEAD; ${scenario === "failed" ? "exit 1" : "echo measured"}`,
        supplementCommand: `echo extra >> '${log}'; echo more`,
      };
      mkdirSync(join(root, ".rsi"));
      writeFileSync(join(root, ".rsi", "goals.md"), goals);
      writeFileSync(join(root, ".rsi", "evolution.json"), JSON.stringify(cfg));
      const make = () =>
        new EvolutionService(async () =>
          rsiSettingsSchema.parse({
            evolutionProviderOverride: "claude/test",
            verifierProviderOverride: "codex/test",
            agentWorkRoot: join(dir, "workspace"),
          })
        );
      let service = make();
      let count = 0,
        audits = 0;
      const plans = new Set<string>();
      const refetch = vi.fn(async () => ({
        entries: [
          { item: { type: "assistant_message", text: "已检查日志" } },
          { item: { type: "reasoning", text: "PRIVATE" } },
        ],
      }));
      const paseo = {
        agents: {
          ref: () => ({ timeline: { refetch } }),
          create: async ({
            cwd,
            config,
            labels,
          }: {
            cwd: string;
            config: { provider: string };
            labels: { rsiRole: string };
          }) => ({
            id: "agent-" + ++count,
            archive: async () => {},
            run: async (prompt: string) => {
              const [round, f, stage, id] = prompt.split(" ");
              expect(labels.rsiRole).toBe(f);
              expect(config.provider).toBe(
                f === "solver" ? "claude/test" : "codex/test"
              );
              const node = {
                id: "work",
                label: "任务",
                task: "测试任务",
                deps: [],
              };
              let value: unknown;
              if (stage === "plan") {
                plans.add(id);
                await vi.waitFor(() => expect(plans.size).toBe(4), {
                  interval: 10,
                  timeout: 3000,
                });
                value = { nodes: [node] };
              }
              if (stage === "review") value = { observations: ["合并"] };
              if (stage === "edit") {
                const key = round === "R1" ? "work" : `${f}-work`;
                value = {
                  nodes: [
                    {
                      ...node,
                      id: key,
                      owner: 1,
                      sources: ["p1:work", "p2:work"],
                    },
                  ],
                  selected: [key],
                  root: key,
                  rationale: "合并相同方案",
                };
              }
              if (stage === "execute") {
                if (f === "solver" && scenario !== "no candidate") {
                  writeFileSync(join(cwd, "rate"), round);
                  git(cwd, "commit", "-am", "change");
                }
                value = { completed: true, result: "完成" };
              }
              if (stage === "audit") {
                audits++;
                expect(prompt).toContain("git rev-parse HEAD");
                if (scenario === "restart" && audits === 1)
                  throw new Error("audit interrupted");
                if (scenario === "paused")
                  await service.control(
                    { projectRootPath: root, action: "pause" },
                    paseo
                  );
                const gap =
                  audits === 1 &&
                  (scenario === "gap" || scenario === "exhausted");
                value = {
                  sufficient: !gap,
                  improved: scenario !== "no gain",
                  constraintsPassed: true,
                  reason: "证据判断",
                  gap: gap ? "缺边界记录" : "",
                  targeted: true,
                  next:
                    scenario === "two rounds" && round === "R1"
                      ? "另一条路径"
                      : "",
                };
              }
              return { status: "idle", lastMessage: JSON.stringify(value) };
            },
          }),
        },
      } as unknown as ServerPaseoApi;
      const status = () =>
        service.control({ projectRootPath: root, action: "status" }, paseo);
      const start = {
        action: "start" as const,
        projectRootPath: root,
        ...cfg,
        goals,
      };
      const wait = async () => {
        await vi.waitFor(
          async () => expect((await status()).running).toBe(false),
          { timeout: 10000 }
        );
        return status();
      };
      try {
        await expect(
          service.control({ ...start, testCommand: "changed" }, paseo)
        ).rejects.toThrow("配置已变化");
        await service.control(start, paseo);
        let state = await wait();
        if (scenario === "no candidate") {
          expect(state.round?.phase).toBe("blocked");
          expect(state.round?.used).toBe(0);
          await service.control(
            { projectRootPath: root, action: "abort", round: 1 },
            paseo
          );
          expect((await status()).round?.phase).toBe("aborted");
          return;
        }
        if (scenario === "paused") {
          expect(state.resumable).toBe(true);
          expect(git(root, "rev-parse", "stable")).toBe(base);
          await service.control(
            { projectRootPath: root, action: "resume" },
            paseo
          );
          state = await wait();
        }
        if (scenario === "restart") {
          expect(state.error).toContain("audit interrupted");
          service.stop();
          service = make();
          await expect(
            service.control({ projectRootPath: root, action: "scan" }, paseo)
          ).rejects.toThrow("授权");
          await service.control(start, paseo);
          state = await wait();
        }
        expect(state.error).toBeUndefined();
        const r = state.round!;
        expect(r.phase).toBe("closed");
        expect(r.number).toBe(scenario === "two rounds" ? 2 : 1);
        expect(r.used).toBe(scenario === "gap" ? 2 : 1);
        expect(readFileSync(log, "utf8").trim()).toBe(
          scenario === "gap"
            ? "full\nextra"
            : scenario === "two rounds"
              ? "full\nfull"
              : "full"
        );
        expect(git(root, "rev-parse", "stable")).toBe(
          ["exhausted", "failed", "no gain"].includes(scenario)
            ? base
            : r.candidate
        );
        expect(git(root, "rev-parse", "main")).toBe(base);
        const earlier = await service.control(
          { projectRootPath: root, action: "status", round: 1 },
          paseo
        );
        expect(earlier.round?.base).toBe(base);
        for (const family of ["solver", "verifier"])
          expect(
            readFileSync(
              join(root, ".rsi/rounds/R1", family, "graph.json"),
              "utf8"
            )
          ).toContain(`${family}-work`);
        const detail = await service.detail(
          {
            projectRootPath: root,
            round: 1,
            id: "solver-work",
            tab: "summary",
          },
          paseo
        );
        expect(detail.text).toContain("已检查日志");
        expect(detail.text).not.toContain("PRIVATE");
      } finally {
        service.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20000
  );
});
