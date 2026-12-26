import { list } from "../server/evolution/issues.js";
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
  it.each(["improved", "failed tests", "no gain", "missing role"] as const)(
    "runs a real git cycle: %s",
    async (scenario) => {
      const root = mkdtempSync(join(tmpdir(), "evolution-test-"));
      const workRoot = mkdtempSync(join(tmpdir(), "rsi-agent-test-"));
      const service = new EvolutionService(async () =>
        rsiSettingsSchema.parse({
          agentWorkRoot: workRoot,
          evolutionProviderOverride: "claude/custom",
          verifierProviderOverride: "codex/check",
        })
      );
      // Neither sibling can finish until both have started in distinct worktrees.
      const pair = () => {
        const dirs = new Set<string>();
        return async (cwd: string) => {
          dirs.add(cwd);
          await vi.waitFor(() => expect(dirs.size).toBe(2), {
            timeout: 3000,
            interval: 10,
          });
        };
      };
      const plansTogether = pair(),
        checksTogether = pair();
      const scans: string[] = [];
      let checked = "";
      let scheduled = 0;
      const paseo = {
        agents: {
          create: async ({
            cwd,
            labels,
            config,
          }: {
            cwd: string;
            labels: { rsiRole: string };
            config: { provider: string };
          }) => ({
            id: `agent-${cwd.split("/").pop()}`,
            archive: async () => {},
            run: async (prompt: string) => {
              expect(config.provider).toBe(
                labels.rsiRole === "verifiers" ? "codex/check" : "claude/custom"
              );
              let reply: unknown;
              switch (labels.rsiRole) {
                case "producers":
                  expect(git(cwd, "remote")).toBe("");
                  expect(git(cwd, "branch", "--list", "evolution")).toBe("");
                  scans.push(git(cwd, "rev-parse", "HEAD"));
                  reply =
                    scans.length === 1
                      ? [
                          {
                            goal: "G001",
                            title: "吞吐量不足",
                            problem: "目标 1000",
                            evidence: "实测 600",
                          },
                        ]
                      : [];
                  break;
                case "schedulers":
                  reply = {
                    publish: ++scheduled === 1,
                    reason: "审核",
                    consumer: "general",
                    verifiers:
                      scenario === "no gain"
                        ? ["general", "other"]
                        : ["general"],
                  };
                  break;
                case "consumers":
                  if (prompt.includes("仅分析")) {
                    reply = {
                      plans: ["批处理", "增大缓存"],
                      evidence: "可复现",
                    };
                    break;
                  }
                  await plansTogether(cwd);
                  if (prompt.includes("本次方案：增大缓存")) {
                    reply = { submitted: false, evidence: "增大缓存无效" };
                    break;
                  }
                  writeFileSync(join(cwd, "rate"), "720");
                  git(cwd, "commit", "-am", "batch");
                  reply = { submitted: true, evidence: "自测 720" };
                  break;
                case "verifiers":
                  if (prompt.includes("独立验证候选")) {
                    if (scenario === "no gain") await checksTogether(cwd);
                    if (scenario === "improved")
                      await service.control(
                        { action: "pause", projectRootPath: root },
                        paseo
                      );
                    checked = git(cwd, "rev-parse", "HEAD");
                    reply = {
                      improved: scenario !== "no gain",
                      constraintsPassed: true,
                      evidence: "独立测量",
                      roleNeed:
                        scenario === "missing role"
                          ? {
                              family: "verifiers",
                              name: "stats",
                              reason: "缺少统计分析",
                              evidence: "结果波动",
                              proposal: "复测显著性",
                            }
                          : undefined,
                    };
                  } else
                    reply = {
                      remaining: "继续排查等待时间",
                      evidence: "仍未解决",
                    };
                  break;
              }
              return { status: "idle", lastMessage: JSON.stringify(reply) };
            },
          }),
        },
      } as unknown as ServerPaseoApi;
      const status = () =>
        service.control({ action: "status", projectRootPath: root }, paseo);
      try {
        git(root, "init", "-b", "main");
        git(root, "config", "user.name", "Test");
        git(root, "config", "user.email", "test@example.com");
        writeFileSync(join(root, "rate"), "600");
        git(root, "add", "rate");
        git(root, "commit", "-m", "base");
        git(root, "branch", "evolution");
        const initial = git(root, "rev-parse", "main");
        mkdirSync(join(root, ".rsi"));
        if (scenario === "no gain") {
          const dir = join(root, ".rsi/roles/verifiers");
          mkdirSync(dir, { recursive: true });
          for (const name of ["general", "other"])
            writeFileSync(join(dir, name + ".md"), name);
        }
        writeFileSync(join(root, ".rsi/goals.md"), "## G001 [P1] 吞吐量 1000");
        writeFileSync(
          join(root, ".rsi/evolution.json"),
          JSON.stringify({
            branch: "evolution",
            testCommand:
              scenario === "failed tests"
                ? 'node -e "process.exit(1)"'
                : "node -e \"if(require('fs').readFileSync('rate','utf8')!=='720') process.exit(1)\"",
          })
        );
        const { branch, goals, testCommand } = await status();
        await expect(
          service.control(
            {
              action: "start",
              projectRootPath: root,
              branch,
              goals,
              testCommand: "different",
            },
            paseo
          )
        ).rejects.toThrow("配置已变化");
        await service.control(
          {
            action: "start",
            projectRootPath: root,
            branch,
            goals,
            testCommand,
          },
          paseo
        );
        if (scenario === "missing role") {
          await vi.waitFor(
            async () => {
              const state = await status();
              expect(state.error).toBeUndefined();
              expect(state.activity).toEqual([]);
              expect(state.issues).toHaveLength(1);
              expect(state.issues[0].closed).toBe(false);
              expect(
                (await list(join(root, ".rsi"))).find((i) => i.review)?.review
                  ?.sources
              ).toEqual([state.issues[0].id]);
            },
            { timeout: 10000 }
          );
          expect(git(root, "rev-parse", "evolution")).toBe(initial);
          expect(scheduled).toBe(1);
          return;
        }
        if (scenario === "improved") {
          await vi.waitFor(
            async () => {
              expect((await status()).running).toBe(false);
              expect(checked).not.toBe("");
            },
            { timeout: 5000 }
          );
          expect(git(root, "rev-parse", "evolution")).toBe(initial);
          await service.control(
            { action: "resume", projectRootPath: root },
            paseo
          );
        }
        await vi.waitFor(
          async () => {
            const state = await status();
            if (state.error) throw new Error(state.error);
            expect(state.issues).toHaveLength(2);
            expect(scheduled).toBe(2);
            expect(state.activity).toEqual([]);
          },
          { timeout: 10000 }
        );
        const { issues, tasks } = await status();
        const checks = tasks.filter((t) => t.family === "verifiers" && t.plan);
        const attempts = tasks.filter(
          (t) => t.family === "consumers" && t.plan
        );
        expect(new Set(attempts.map((t) => t.plan)).size).toBe(2);
        expect(checks.length).toBeGreaterThan(0);
        const delivery = attempts.find((t) => t.plan === checks[0].plan)!;
        expect(delivery.agentId).toMatch(/^agent-/);
        expect(delivery).not.toHaveProperty("prompt");
        expect(delivery).not.toHaveProperty("evidence");
        expect(
          tasks
            .filter((t) => t.cwd)
            .every(
              (t) =>
                t.cwd?.startsWith(workRoot + "/") &&
                t.cwd.includes("/" + t.family + "/")
            )
        ).toBe(true);
        expect(tasks.find((t) => t.family === "producers")?.issueIds).toEqual(
          delivery.issueIds
        );
        expect(tasks.find((t) => t.family === "merge")?.state).toBe(
          scenario === "improved" ? "done" : "skipped"
        );
        if (scenario === "failed tests")
          expect(tasks.find((t) => t.family === "integration")?.state).toBe(
            "failed"
          );
        const input = {
          projectRootPath: root,
          id: delivery.id,
          tab: "evidence" as const,
        };
        expect((await service.detail(input, paseo)).text).toContain("自测 720");
        await expect(
          service.detail({ ...input, projectRootPath: workRoot }, paseo)
        ).rejects.toThrow("任务不存在");
        const parent = issues.find((i) => i.closed)!;
        const child = issues.find((i) => !i.closed)!;
        expect(child.markdown).toContain(parent.id);
        expect(child.markdown).toContain("增大缓存无效");
        expect(child.markdown).toContain("独立测量");
        expect(child.priority).toBe(1);
        for (const [, file] of child.markdown.matchAll(
          /\]\(\.\.\/evidence\/([^)]*)\)/g
        ))
          expect(
            readFileSync(join(root, ".rsi/evidence", file), "utf8").length
          ).toBeGreaterThan(0);
        expect(git(root, "rev-parse", "evolution")).toBe(
          scenario === "improved" ? checked : initial
        );
        expect(scans).toEqual(
          scenario === "improved" ? [initial, checked] : [initial]
        );
        expect(git(root, "rev-parse", "main")).toBe(initial);
        writeFileSync(join(root, ".rsi/goals.md"), "## G002 [P0] 新目标");
        expect((await status()).goals).toContain("新目标");
        expect((await status()).issues).toEqual(issues);
      } finally {
        service.stop();
        rmSync(workRoot, { force: true, recursive: true });
        rmSync(root, { force: true, recursive: true });
      }
    }
  );
});
