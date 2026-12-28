import { expect, it } from "vitest";
import { AgentPool, globalLimit, limits, parallel } from "../server/evolution/concurrency.js";
import {
  evolutionGuide,
  renderRsiClaudeMd,
} from "../server/templates/claude-md.js";

it("shares 32 slots across projects and gives the next opportunity to the other organization", async () => {
  const pool = new AgentPool();
  expect(limits).toEqual({ solver: 8, verifier: 4 });
  expect(globalLimit).toBe(32);
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const release: (() => void)[] = [];
  const solvers = Array.from({ length: 36 }, (_, i) =>
    pool.run("solver", async () => {
      started.push(`solver-${i}`);
      peak = Math.max(peak, ++active);
      if (i < 32) await new Promise<void>((resolve) => release.push(resolve));
      active--;
    })
  );
  const verifier = pool.run("verifier", async () => {
    started.push("verifier");
    peak = Math.max(peak, ++active);
    active--;
  });
  await Promise.resolve();
  expect(started).toHaveLength(32);
  release.shift()!();
  await verifier;
  expect(started[32]).toBe("verifier");
  release.forEach((done) => done());
  await Promise.all(solvers);
  expect(peak).toBe(32);
  expect(active).toBe(0);
});

it("skips paused jobs, drains after resume and frees slots on failure", async () => {
  const pool = new AgentPool();
  let ready = false;
  const events: string[] = [];
  const paused = pool.run(
    "solver",
    async () => events.push("resumed"),
    () => ready
  );
  await expect(
    parallel([0, 1, 2, 3, 4], async (i) =>
      pool.run("solver", async () => {
        if (i < 4) throw Error("failure");
        events.push("continued");
      })
    )
  ).rejects.toThrow("failure");
  expect(events).toEqual(["continued"]);
  ready = true;
  pool.drain();
  await paused;
  expect(events).toEqual(["continued", "resumed"]);
});

it("requires parallel execution in new guides and when injecting older project guides", () => {
  const rule = "严禁将无依赖的任务串行处理";
  expect(renderRsiClaudeMd()).toContain(rule);
  expect(evolutionGuide("## 元工作流\n项目规则").workflow).toContain(rule);
  expect(evolutionGuide(renderRsiClaudeMd()).workflow.split(rule)).toHaveLength(
    2
  );
});
