import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { z } from "zod";
import type { controlEvolution, taskDetail } from "../../shared/rpc.js";
import { roundSchema } from "../../shared/round.js";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { RsiSettingsValues } from "../../shared/settings.js";
import { withAtomicLock } from "../wiki/lock.js";
import {
  Archive,
  configuration,
  fingerprint,
  history,
  readRound,
  sealed,
  type Config,
  type RecordData,
} from "./round.js";
import { agents } from "./concurrency.js";
import { Engine } from "./engine.js";
import { inspectTask, traceSummary } from "./inspect.js";
import * as git from "./git.js";

type Control = z.output<typeof controlEvolution.input>;
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
export class EvolutionService {
  private projects = new Map<string, Project>();
  constructor(private settings: () => Promise<RsiSettingsValues>) {}
  stop() {
    for (const project of this.projects.values()) project.stop();
  }
  private async project(path: string) {
    if (!isAbsolute(path)) throw new Error("请指定项目绝对路径");
    const root = await realpath(path);
    let p = this.projects.get(root);
    if (!p) {
      p = new Project(root, this.settings);
      this.projects.set(root, p);
    }
    return p;
  }
  async control(input: Control, paseo: ServerPaseoApi) {
    return (await this.project(input.projectRootPath)).control(input, paseo);
  }
  async detail(
    input: z.output<typeof taskDetail.input>,
    paseo: ServerPaseoApi
  ) {
    const project = await this.project(input.projectRootPath);
    const live =
      project.active?.number === input.round ? project.active : undefined;
    const r = live ?? (await readRound(project.dir, input.round));
    const node = r.tasks.find((t) => t.id === input.id);
    if (!node) throw new Error("未找到节点");
    if (input.tab === "summary") {
      const trace = node.trace || (await traceSummary(paseo, node.agentId));
      return {
        text: `任务\n${node.task}\n\n完成情况\n${node.result || node.error || "尚无交付"}\n\n轨迹摘要\n${trace || "暂无公开轨迹"}`,
      };
    }
    const file = r.files[node.id];
    return {
      text: await inspectTask(
        paseo,
        {
          ...node,
          cwd: live ? node.cwd : undefined,
          prompt: node.task,
          evidence: file ? join(project.dir, "evidence", file) : undefined,
        },
        input.tab
      ),
    };
  }
}
class Project {
  readonly dir: string;
  active?: RecordData;
  private job?: Promise<void>;
  private paused = false;
  private disposed = false;
  private error?: string;
  private approval?: string;
  private wake = new Set<() => void>();
  constructor(
    private root: string,
    private settings: () => Promise<RsiSettingsValues>
  ) {
    this.dir = join(root, ".rsi");
  }
  private release() {
    for (const f of this.wake) f();
    this.wake.clear();
    agents.drain();
  }
  stop() {
    this.disposed = true;
    this.release();
  }
  private async ready() {
    while (this.paused && !this.disposed)
      await new Promise<void>((resolve) => this.wake.add(resolve));
    if (this.disposed) throw new Error("服务已停止");
    if (fingerprint(await configuration(this.dir)) !== this.approval)
      throw new Error("目标或配置已变化，请重新确认");
  }
  private async loop(cfg: Config, paseo: ServerPaseoApi, workspaceId?: string) {
    const seen = new Set<string>();
    while (true) {
      await this.ready();
      const numbers = await history(this.dir);
      const last = numbers.at(-1);
      const latest = last ? await readRound(this.dir, last) : undefined;
      const base = await git.stable(this.root, cfg.branch);
      await git.assertAvailable(this.root, cfg.branch);
      const resume = latest && !sealed(latest) ? latest : undefined;
      if (resume && resume.approval !== this.approval)
        throw new Error("未完成轮次与当前配置不符，请恢复原配置或明确中止");
      if (resume?.promoting && base === resume.candidate) {
        resume.phase = "closed";
        resume.outcome = "已合入（恢复时核对稳定版本）";
        resume.error = undefined;
        const d = resume.tasks.find((t) => t.stage === "decision");
        if (d) {
          d.state = "done";
          d.result = resume.outcome;
          d.ended = Date.now();
        }
        await new Archive(this.dir, resume).finish();
        return;
      }
      if (resume && resume.base !== base)
        throw new Error("稳定版本已变化，请中止旧轮并重新确认");
      const number = resume?.number ?? (last ?? 0) + 1;
      const r: RecordData = resume ?? {
        number,
        branch: cfg.branch,
        base,
        budget: cfg.validationRunsPerRound,
        used: 0,
        approval: fingerprint(cfg),
        tasks: [],
        answers: {},
        files: {},
        hashes: {},
        phase: "planning",
      };
      this.active = r;
      r.error = undefined;
      r.phase = "planning";
      const archive = new Archive(this.dir, r);
      let next: string;
      try {
        await archive.save();
        let prev: RecordData | undefined;
        for (let i = number - 1; i >= 1; i--) {
          const old = await readRound(this.dir, i);
          if (old.phase === "closed") {
            prev = old;
            break;
          }
        }
        const engine = new Engine(
          this.root,
          cfg,
          archive,
          prev,
          paseo,
          this.settings,
          () => this.ready(),
          () => !this.paused || this.disposed,
          workspaceId
        );
        next = await engine.run();
      } catch (e) {
        r.phase = "blocked";
        r.error = describe(e);
        for (const t of r.tasks)
          if (t.state === "running" || t.state === "queued")
            t.state = "blocked";
        await archive.save();
        throw e;
      }
      if (!next || seen.has(next)) return;
      seen.add(next);
    }
  }
  async control(input: Control, paseo: ServerPaseoApi) {
    if (input.action !== "status")
      await withAtomicLock(join(this.dir, "control"), async () => {
        const action = input.action;
        if (action === "pause") {
          if (this.job) this.paused = true;
          return;
        }
        if (action === "resume") {
          if (!this.job || !this.paused) throw new Error("无可恢复的运行");
          this.paused = false;
          this.release();
          return;
        }
        if (this.job || this.disposed) throw new Error("已有运行或服务已停止");
        if (action === "abort") {
          await withAtomicLock(
            join(this.dir, "execution"),
            async () => {
              const last = (await history(this.dir)).at(-1);
              if (!last || input.round !== last)
                throw new Error("轮次已经变化");
              const r = await readRound(this.dir, last);
              if (sealed(r)) throw new Error("已结轮");
              if (
                r.promoting &&
                (await git.stable(this.root, r.branch)) === r.candidate
              )
                throw new Error("已经合入，请重新授权完成归档");
              r.phase = "aborted";
              r.outcome = "用户中止";
              for (const n of r.tasks)
                if (n.state === "running" || n.state === "queued")
                  n.state = "blocked";
              await new Archive(this.dir, r).finish();
              this.error = undefined;
            },
            { timeoutMs: 1000 }
          );
          return;
        }
        const cfg = await configuration(this.dir);
        if (action === "start") {
          for (const key of Object.keys(cfg) as (keyof Config)[])
            if (cfg[key] !== input[key])
              throw new Error("配置已变化，请刷新后重新确认");
        } else if (this.approval !== fingerprint(cfg))
          throw new Error("请先在启动配置中确认授权");
        await git.stable(this.root, cfg.branch);
        await git.assertAvailable(this.root, cfg.branch);
        this.approval = fingerprint(cfg);
        this.paused = false;
        this.error = undefined;
        this.job = withAtomicLock(
          join(this.dir, "execution"),
          () => this.loop(cfg, paseo, input.workspaceId),
          { timeoutMs: 1000 }
        )
          .catch((e) => {
            this.error = describe(e);
          })
          .finally(() => {
            this.job = undefined;
            this.active = undefined;
            this.paused = false;
          });
      });
    let configError: string | undefined;
    const cfg = await configuration(this.dir).catch((e) => {
      configError = describe(e);
      return {
        branch: "",
        goals: "",
        testCommand: "",
        validationRunsPerRound: 1,
        supplementCommand: "",
        solverCount: 8,
        verifierCount: 4,
      };
    });
    const rounds = await history(this.dir);
    const number =
      input.action === "status" && input.round
        ? input.round
        : (this.active?.number ?? rounds.at(-1));
    const record = number
      ? this.active?.number === number
        ? this.active
        : await readRound(this.dir, number)
      : undefined;
    const round = record ? roundSchema.parse(record) : undefined;
    if (round && record && !sealed(record) && !this.job) {
      round.phase = "blocked";
      round.error ??= "运行中断，请在启动配置重新授权以继续原轮次";
    }
    return {
      ...cfg,
      configError,
      stable: cfg.branch
        ? await git.stable(this.root, cfg.branch).catch(() => undefined)
        : undefined,
      rounds,
      round,
      running: !!this.job && !this.paused,
      resumable: !!this.job && this.paused,
      error: this.error,
    };
  }
}
