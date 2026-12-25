import { expect, it } from "vitest";
import { AgentPool, parallel } from "../server/evolution/concurrency.js";
import type { Family } from "../server/evolution/actors.js";
import {
  evolutionGuide,
  renderRsiClaudeMd,
} from "../server/templates/claude-md.js";

it("shares the total and family limits across projects without head-of-line blocking", async () => {
  const pool = new AgentPool();
  const active = { producers: 0, consumers: 0, schedulers: 0, verifiers: 0 };
  const peak = { ...active };
  let total = 0,
    max = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const submit = (family: Family) =>
    pool.run(family, async () => {
      peak[family] = Math.max(peak[family], ++active[family]);
      max = Math.max(max, ++total);
      await gate;
      active[family]--;
      total--;
    });
  const jobs = Array.from({ length: 2 }, () =>
    ["producers", "schedulers", "verifiers", "consumers"].flatMap((f) =>
      Array.from({ length: 20 }, () => submit(f as Family))
    )
  ).flat();
  await Promise.resolve();
  expect(active).toEqual({
    producers: 16,
    schedulers: 4,
    verifiers: 4,
    consumers: 8,
  });
  release();
  await Promise.all(jobs);
  // Saturate consumers separately, without competing for the 32 shared slots.
  await Promise.all(Array.from({ length: 24 }, () => submit("consumers")));
  expect(peak).toEqual({
    producers: 16,
    consumers: 16,
    schedulers: 4,
    verifiers: 4,
  });
  expect(max).toBe(32);
  expect(total).toBe(0);
});

it("skips paused jobs, drains after resume and frees slots on failure", async () => {
  const pool = new AgentPool();
  let ready = false;
  const events: string[] = [];
  const paused = pool.run(
    "schedulers",
    async () => events.push("resumed"),
    () => ready
  );
  await expect(
    parallel([0, 1, 2, 3, 4], async (i) =>
      pool.run("schedulers", async () => {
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
