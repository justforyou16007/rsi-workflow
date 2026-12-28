import { z } from "zod";
import { join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { roundSchema, type TaskNode } from "../../shared/round.js";
import { atomicWriteJson, atomicWriteFile } from "../wiki/lock.js";
import { optional, parseGoals, text } from "./actors.js";
import { limits } from "./concurrency.js";

const config = z
  .object({
    branch: text,
    testCommand: text,
    validationRunsPerRound: z.number().int().positive().default(1),
    supplementCommand: z.string().trim().default(""),
    solverCount: z.number().int().min(1).max(32).default(limits.solver),
    verifierCount: z.number().int().min(1).max(32).default(limits.verifier),
  })
  .strict();
export type Config = z.infer<typeof config> & { goals: string };
export async function configuration(dir: string): Promise<Config> {
  const goals = await optional(join(dir, "goals.md"));
  parseGoals(goals);
  const value = config.parse(
    JSON.parse(await readFile(join(dir, "evolution.json"), "utf8"))
  );
  const normalize = (command: string) =>
    command.trim().replace(/;+$/, "").trim().replace(/\s+/g, " ");
  if (
    value.supplementCommand &&
    normalize(value.supplementCommand) === normalize(value.testCommand)
  )
    throw new Error("补查不能重复完整实验");
  return { ...value, goals };
}
export const digest = (data: string) =>
  createHash("sha256").update(data).digest("hex");
export const fingerprint = (settings: Config) =>
  digest(JSON.stringify(settings));
const recordSchema = roundSchema.extend({
  approval: z.string(),
  branch: text,
  files: z.record(z.string(), z.string().regex(/^[0-9a-f-]+\.(json|log)$/)),
  hashes: z.record(z.string(), z.string()),
  answers: z.record(z.string(), z.unknown()),
  promoting: z.boolean().optional(),
});
export type RecordData = z.infer<typeof recordSchema>;
export const sealed = (r: RecordData) =>
  r.phase === "closed" || r.phase === "aborted";
export const folder = (dir: string, n: number) => join(dir, "rounds", `R${n}`);
export async function history(dir: string) {
  return (
    await readdir(join(dir, "rounds")).catch((e) => {
      if (e.code === "ENOENT") return [] as string[];
      throw e;
    })
  )
    .filter((f) => /^R[1-9]\d*$/.test(f))
    .map((f) => Number(f.slice(1)))
    .sort((a, b) => a - b);
}
export async function readRound(dir: string, n: number) {
  const r = recordSchema.parse(
    JSON.parse(await readFile(join(folder(dir, n), "round.json"), "utf8"))
  );
  if (r.number !== n || r.used < 0 || r.used > r.budget)
    throw new Error("轮次记录不一致");
  return r;
}
export class Archive {
  private writes = Promise.resolve();
  constructor(
    readonly dir: string,
    readonly r: RecordData
  ) {}
  save() {
    // Serialize snapshots at the point a worker changes state, not when disk I/O completes.
    const snapshot = structuredClone(this.r);
    this.writes = this.writes.then(() =>
      atomicWriteJson(
        join(folder(this.dir, snapshot.number), "round.json"),
        snapshot
      )
    );
    return this.writes;
  }
  async finish() {
    const r = this.r;
    const path = folder(this.dir, r.number);
    r.report = [
      `# 第 ${r.number} 轮 · ${r.outcome}`,
      `基线 ${r.base} · 候选 ${r.candidate ?? "无"} · 验证环境 ${r.used}/${r.budget}`,
      ...r.tasks.map(
        (t) =>
          `## ${t.id} ${t.label} · ${t.state}\n${t.error ?? t.result ?? t.task}${r.files[t.id] ? `\n[证据](../../evidence/${r.files[t.id]})` : ""}`
      ),
    ].join("\n\n");
    await Promise.all([
      atomicWriteFile(join(path, "report.md"), r.report),
      ...["solver", "verifier"].map((f) =>
        atomicWriteJson(
          join(path, f, "graph.json"),
          r.tasks.filter((t) => t.family === f)
        )
      ),
    ]);
    await this.save();
  }
  node(
    family: TaskNode["family"],
    stage: TaskNode["stage"],
    index: number,
    label: string,
    task: string,
    deps: string[] = []
  ) {
    const id = `${family}:${stage}:${index}`;
    let n = this.r.tasks.find((t) => t.id === id);
    if (!n) {
      n = {
        id,
        family,
        stage,
        label,
        task,
        deps,
        base: this.r.base,
        state: "queued",
        started: 0,
      };
      this.r.tasks.push(n);
    }
    return n;
  }
}
