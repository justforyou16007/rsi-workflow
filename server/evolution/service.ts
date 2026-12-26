import { agents, parallel } from "./concurrency.js";
import type { Family } from "./actors.js";
import { list, save, issue, link, type Issue } from "./issues.js";
import { requestRole } from "./reviews.js";
import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { taskDirectory } from "./workdir.js";
import { inspectTask } from "./inspect.js";
import type { TaskNode, TaskTab } from "../../shared/rpc.js";
type Task = TaskNode & { prompt?: string; evidence?: string };
import { promisify } from "node:util";
import { z } from "zod";
import type { ServerPaseoApi } from "../paseo-types.js";
import type { RsiSettingsValues } from "../../shared/settings.js";
import {
  atomicWriteFile,
  atomicWriteJson,
  withAtomicLock,
} from "../wiki/lock.js";
import {
  Actors,
  conclusion,
  finding,
  loadRoles,
  roleNeed,
  optional,
  parseGoals,
  route,
  text,
  verdict,
} from "./actors.js";
import * as git from "./git.js";

interface Control {
  projectRootPath: string;
  workspaceId?: string;
  action: "start" | "status" | "pause" | "resume" | "scan";
  goals?: string;
  branch?: string;
  testCommand?: string;
}
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

// A project file proposes the command; only a matching panel confirmation authorizes it.
async function configuration(dir: string) {
  const goals = await optional(join(dir, "goals.md"));
  const raw = await optional(join(dir, "evolution.json"));
  let branch = "",
    testCommand = "",
    configError: string | undefined;
  try {
    if (!raw)
      throw new Error(
        "请在项目主会话中确认演进方案，等待写入 .rsi/evolution.json"
      );
    const settings = z
      .object({ branch: text, testCommand: text })
      .strict()
      .parse(JSON.parse(raw));
    branch = settings.branch;
    testCommand = settings.testCommand;
    parseGoals(goals);
  } catch (e) {
    configError = "配置未就绪：" + describe(e);
  }
  return { goals, branch, testCommand, configError };
}
export class EvolutionService {
  private projects = new Map<string, Project>();
  constructor(private settings: () => Promise<RsiSettingsValues>) {}
  stop() {
    for (const project of this.projects.values()) project.stop();
  }
  async detail(
    input: { projectRootPath: string; id: string; tab: TaskTab },
    paseo: ServerPaseoApi
  ) {
    const project = this.projects.get(await realpath(input.projectRootPath));
    const task = project?.tasks.get(input.id);
    if (!task) throw new Error("任务不存在或已过期");
    return { text: await inspectTask(paseo, task, input.tab) };
  }
  async control(input: Control, paseo: ServerPaseoApi) {
    if (!isAbsolute(input.projectRootPath))
      throw new Error("请指定项目绝对路径");
    const root = await realpath(input.projectRootPath);
    let project = this.projects.get(root);
    if (!project) {
      project = new Project(root, this.settings);
      this.projects.set(root, project);
    }
    return project.control(input, paseo);
  }
}
class Project {
  readonly dir: string;
  private workspaceId?: string;
  private branch = "";
  private testCommand = "";
  private running = false;
  private disposed = false;
  private scan = false;
  private job?: Promise<void>;
  private error?: string;
  readonly tasks = new Map<string, Task>();
  private byDirectory = new Map<string, Task>();
  private activity = new Set<string>();
  private wake?: () => void;
  private actors!: Actors;
  private skipped = new Set<string>();
  constructor(
    private root: string,
    private settings: () => Promise<RsiSettingsValues>
  ) {
    this.dir = join(root, ".rsi");
  }
  stop() {
    this.running = false;
    this.disposed = true;
    this.wake?.();
    agents.drain();
  }
  private async ready() {
    while (!this.running && !this.disposed)
      await new Promise<void>((resolve) => {
        const prev = this.wake;
        this.wake = () => {
          prev?.();
          resolve();
        };
      });
    if (this.disposed) throw new Error("演进服务已停止");
  }
  private async runtime() {
    await atomicWriteJson(join(this.dir, "runtime.json"), {
      branch: this.branch,
      testCommand: this.testCommand,
      running: this.running,
      activity: [...this.activity],
      scan: this.scan,
      error: this.error,
    });
  }
  private kick(paseo: ServerPaseoApi) {
    if (this.job) return;
    this.job = withAtomicLock(
      join(this.dir, "execution"),
      async () => {
        this.actors = new Actors(
          paseo,
          await this.settings(),
          await loadRoles(this.dir),
          this.dir,
          () => this.ready(),
          this.workspaceId,
          (cwd, data) => {
            const task = this.byDirectory.get(cwd);
            if (task) Object.assign(task, data, { state: "running" });
          }
        );
        await this.loop();
      },
      { timeoutMs: 1000 }
    )
      .catch((e) => {
        this.error = describe(e);
        this.running = false;
      })
      .finally(async () => {
        await this.runtime().catch((e) => {
          this.error = describe(e);
          this.running = false;
        });
        this.job = undefined;
        if (this.running && this.scan) this.kick(paseo);
      });
  }
  async control(input: Control, paseo: ServerPaseoApi) {
    const action = input.action;
    if (action !== "status")
      await withAtomicLock(this.dir, async () => {
        if (action === "pause") {
          this.running = false;
          await this.runtime();
          return;
        }
        if (action === "start") {
          if (this.job || this.running)
            throw new Error("已有任务，请恢复或等待本轮完成");
          const cfg = await configuration(this.dir);
          if (cfg.configError) throw new Error(cfg.configError);
          if (
            cfg.branch !== input.branch ||
            cfg.testCommand !== input.testCommand ||
            cfg.goals !== input.goals
          )
            throw new Error("配置已变化，请刷新后重新确认");
          await git.stable(this.root, cfg.branch);
          await git.assertAvailable(this.root, cfg.branch);
          this.workspaceId = input.workspaceId;
          this.branch = cfg.branch;
          this.testCommand = cfg.testCommand;
        }
        if (action === "resume" && !this.job)
          throw new Error("请重新确认配置后启动");
        if (!this.branch || !this.testCommand)
          throw new Error(
            "首次使用或插件重载后，请在面板重新确认分支及命令并启动"
          );
        if (action === "scan" && !this.running) throw new Error("请先恢复演进");
        if (action !== "resume" || this.error) {
          this.scan = true;
          this.skipped.clear();
        }
        this.error = undefined;
        this.running = true;
        this.wake?.();
        this.wake = undefined;
        agents.drain();
        await this.runtime();
        this.kick(paseo);
      });
    const cfg = await configuration(this.dir);
    const active = this.running || !!this.job;
    return {
      ...cfg,
      branch: active ? this.branch : cfg.branch,
      testCommand: active ? this.testCommand : cfg.testCommand,
      resumable: !this.running && !!this.job,
      running: this.running,
      activity: [...this.activity],
      stable: this.branch
        ? await this.head().catch(() => undefined)
        : undefined,
      tasks: Array.from(
        this.tasks.values(),
        ({ prompt, evidence, ...node }) => ({
          ...node,
          issueIds: [...node.issueIds],
        })
      ),
      issues: (await list(this.dir)).filter((i) => !i.review),
      error: this.error,
    };
  }
  private head() {
    return git.stable(this.root, this.branch);
  }
  private async track<T>(
    family: Task["family"],
    base: string,
    label: string,
    issueId: string | undefined,
    plan: string | undefined,
    run: (node: Task) => Promise<T>
  ) {
    const node: Task = {
      id: randomUUID(),
      started: Date.now(),
      family,
      base,
      label,
      issueIds: issueId ? [issueId] : [],
      plan,
      state: "queued",
    };
    this.tasks.set(node.id, node);
    try {
      const result = await run(node);
      if (node.state !== "failed" && node.state !== "skipped")
        node.state = "done";
      return result;
    } catch (e) {
      node.state = "failed";
      node.error = describe(e).slice(0, 2000);
      throw e;
    } finally {
      node.ended = Date.now();
      // Keep every live node, but only a bounded recent history in memory.
      const finished = [...this.tasks.values()]
        .filter((t) => t.ended)
        .sort((a, b) => a.ended! - b.ended!);
      for (const old of finished.slice(0, -100)) this.tasks.delete(old.id);
    }
  }
  private async roleTree<T>(
    family: Family,
    base: string,
    label: string,
    fn: (cwd: string) => Promise<T>,
    issueId?: string,
    plan?: string
  ) {
    return this.track(family, base, label, issueId, plan, (node) =>
      agents.run(
        family,
        () => this.tree(node, fn, family === "consumers" ? plan : undefined),
        () => this.running || this.disposed
      )
    );
  }
  private async tree<T>(
    node: Task,
    fn: (cwd: string) => Promise<T>,
    branch?: string
  ) {
    await this.ready();
    node.state = "preparing";
    const { base, label } = node;
    const isolated = node.family === "producers";
    const cwd = await taskDirectory(
      (await this.settings()).agentWorkRoot,
      this.root,
      node.family
    );
    node.cwd = cwd;
    this.byDirectory.set(cwd, node);
    const task = `${label} ${node.issueIds.join(",")} · ${cwd}`;
    this.activity.add(task);
    try {
      await this.runtime();
      if (isolated) await git.experiment(this.root, cwd, base);
      else await git.checkout(this.root, cwd, base, branch);
      try {
        return await fn(cwd);
      } finally {
        await (
          isolated
            ? git.cleanupExperiment(cwd, base)
            : git.cleanup(this.root, cwd)
        ).catch(() => {
          this.activity.add(`保留待检查目录 ${cwd}`);
        });
      }
    } finally {
      this.byDirectory.delete(cwd);
      this.activity.delete(task);
    }
  }
  private async produce() {
    const goals = await optional(join(this.dir, "goals.md"));
    const priorities = parseGoals(goals);
    const base = await this.head();
    const history = (await list(this.dir))
      .filter((i) => !i.review)
      .map((i) => `${i.id} ${i.closed ? "CLOSED" : "OPEN"} ${i.title}`)
      .join("\n");
    const reports = await parallel(
      Object.keys(this.actors.roles.producers),
      async (name) =>
        this.roleTree("producers", base, `生产 ${name}`, async (cwd) => {
          const { value, file } = await this.actors.ask(
            "producers",
            name,
            cwd,
            `只针对稳定版本 ${base} 与目标的真实差距生产问题；只为收集证据开展实验，不修改分支。引用目标原文、实测差距、复现方法，不将假设当事实。不要重复已有问题，无发现返回 []。\n${goals}\n已有：${history}`,
            z.array(finding),
            '[{"goal":"G001","title":"问题标题","problem":"目标原文、差距及验证方式","evidence":"报告"}]'
          );
          await git.assertTested(cwd, base);
          return { value, file };
        })
    );
    // Commit findings in role order so concurrent producers cannot publish duplicates.
    const open = (await list(this.dir)).filter((i) => !i.closed && !i.review);
    for (const { value, file } of reports) {
      for (const item of value) {
        const p = priorities.get(item.goal);
        if (p === undefined) throw new Error(`目标不存在：${item.goal}`);
        const existing = open.find(
          (i) => i.goal === item.goal && i.title === item.title
        );
        if (existing) {
          await requestRole(this.dir, existing, item, file);
          continue;
        }
        const source = issue(
          item.title,
          item.goal,
          p,
          `稳定版本 ${base}\n\n## 生产依据\n${goals}\n\n${item.problem}\n\n${
            item.evidence
          } ${link(file)}\n\n## 本轮尝试\n`
        );
        const producer = [...this.tasks.values()].find(
          (t) => t.evidence === file
        );
        producer?.issueIds.push(source.id);
        open.push(source);
        await save(this.dir, source);
        await requestRole(this.dir, source, item, file);
      }
    }
  }
  private async loop() {
    while (true) {
      await this.ready();
      this.actors.roles = await loadRoles(this.dir);
      await this.runtime();
      if (this.scan) {
        this.scan = false;
        await this.produce();
      }
      const records = await list(this.dir);
      const blocked = new Set(
        records
          .filter((i) => i.review && !i.closed)
          .flatMap((i) => i.review!.sources)
      );
      const all = records.filter((i) => !i.review);
      // Recover a crash after writing a follow-up but before closing its parent.
      for (const child of all) {
        const parent =
          child.parent && all.find((i) => i.id === child.parent && !i.closed);
        if (parent) {
          parent.closed = true;
          parent.markdown += `\n\n派生：[${child.id}](${child.id}.md)`;
          await save(this.dir, parent);
        }
      }
      const pending = all.filter(
        (i) => !i.closed && !blocked.has(i.id) && !this.skipped.has(i.id)
      );
      if (!pending.length) {
        if (this.scan) continue;
        await this.runtime();
        return;
      }
      // Each issue has one owner. Independent issues, including those routed
      // to the same specialty, use separate checkouts and agent sessions.
      const base = await this.head();
      let mergeTail = Promise.resolve();
      await parallel(pending, async (item) => {
        const roles = this.actors.roles;
        const schedulers = Object.keys(roles.schedulers);
        const decision = await this.roleTree(
          "schedulers",
          base,
          `调度`,
          (cwd) =>
            this.actors.ask(
              "schedulers",
              schedulers[item.created % schedulers.length],
              cwd,
              `核查证据和目标关联，去重、分类。若无新的可行方向、没有证据或重复则不发布，保留 OPEN；否则选一个消费者和至少一个验证者（使用文件名不含扩展名）。消费者 ${JSON.stringify(
                roles.consumers
              )}，验证者 ${JSON.stringify(roles.verifiers)}。已知问题：${all
                .map((i) => i.id + " " + i.title)
                .join("\n")}\n${item.markdown}`,
              route,
              '{"publish":true,"reason":"判断依据","consumer":"general","verifiers":["general"]}'
            ),
          item.id
        );
        const { publish, reason, consumer, verifiers } = decision.value;
        const missing = await requestRole(
          this.dir,
          item,
          decision.value,
          decision.file
        );
        if (!publish || missing) {
          item.markdown += `\n\n暂不派发：${reason} ${link(decision.file)}`;
          await save(this.dir, item);
          this.skipped.add(item.id);
          return;
        }
        if (
          !roles.consumers[consumer] ||
          !verifiers.length ||
          verifiers.some((v) => !roles.verifiers[v])
        ) {
          this.skipped.add(item.id);
          item.markdown += `\n\n调度未匹配到有效角色，未派发。${link(
            decision.file
          )}`;
          await save(this.dir, item);
          return;
        }
        const names = [...new Set(verifiers)];
        const tips = await this.prepare(item, consumer, await this.head());
        const blockedNow = async () =>
          (await list(this.dir)).some(
            (i) => !i.closed && i.review?.sources.includes(item.id)
          );
        for (const { tip, branch } of tips) {
          // Integration depends on the previous promotion. Do not hold a
          // consumer slot while waiting for the branch or verifier slots.
          const previous = mergeTail;
          mergeTail = this.track(
            "merge",
            tip,
            "合入队列",
            item.id,
            branch,
            async (node) => {
              await previous;
              node.state = "running";
              node.prompt = `候选提交 ${tip}，等待验证和集成测试通过后更新 ${this.branch}`;
              if (await blockedNow()) {
                node.state = "skipped";
                return;
              }
              const merged = await this.integrate(item, tip, names, branch);
              if (!merged) node.state = "skipped";
              else node.label = "已合入";
            }
          );
          await mergeTail;
        }
        if (!(await blockedNow())) await this.close(item, names[0]);
      });
    }
  }
  private async prepare(item: Issue, name: string, base: string) {
    const plans = await this.roleTree(
      "consumers",
      base,
      `分析`,
      (cwd) =>
        this.actors.ask(
          "consumers",
          name,
          cwd,
          `在 ${base} 复现问题，阅读历史和 Wiki。给出一至三个不同的具体方案，不再存在或没有新思路则返回空列表；本轮仅分析。\n${item.markdown}`,
          z.object({
            roleNeed: roleNeed.optional(),
            plans: z.array(text).max(3),
            evidence: text,
          }),
          '{"plans":["方案"],"evidence":"复现报告"}'
        ),
      item.id
    );
    item.markdown += `\n\n## ${name} 复核 ${base}\n${
      plans.value.evidence
    } ${link(plans.file)}`;
    await save(this.dir, item);
    const tips: { tip: string; branch: string }[] = [];
    if (await requestRole(this.dir, item, plans.value, plans.file)) return tips;
    const attempts = await parallel(plans.value.plans, async (plan) => {
      const branch = `rsi/${item.id}/${randomUUID()}`;
      return this.roleTree(
        "consumers",
        base,
        `实施 ${name}`,
        async (cwd) => {
          const report = await this.actors.ask(
            "consumers",
            name,
            cwd,
            `仅在分支 ${branch} 实现并自测以下方案，成功须 git commit 并保持干净，不允许修改其他分支。不能完成时记录失败依据。\n${item.markdown}\n本次方案：${plan}`,
            z.object({
              roleNeed: roleNeed.optional(),
              submitted: z.boolean(),
              evidence: text,
            }),
            '{"submitted":true,"evidence":"动作和自测结果"}'
          );
          const missing = await requestRole(
            this.dir,
            item,
            report.value,
            report.file
          );
          const tip =
            !missing && report.value.submitted
              ? await git.delivery(cwd, base, branch)
              : null;
          return { plan, branch, tip, report };
        },
        item.id,
        branch
      );
    });
    for (const { plan, branch, tip, report } of attempts) {
      if (tip && tip !== base) tips.push({ tip, branch });
      item.markdown += `\n\n### ${plan} · ${branch}\n${
        report.value.evidence
      } ${link(report.file)}\n交付：${
        tip && tip !== base ? tip : "未交付，未产生稳定增益"
      }`;
    }
    await save(this.dir, item);
    return tips;
  }
  private async integrate(
    item: Issue,
    tip: string,
    names: string[],
    branch: string
  ) {
    const base = await this.head();
    let next: string;
    try {
      next = await git.candidate(this.root, base, tip);
    } catch (e) {
      item.markdown += `\n\n${tip} 未合入：${describe(e)}`;
      await save(this.dir, item);
      return;
    }
    if (next === base) return;
    const checks = await parallel(names, async (name) => {
      const check = await this.roleTree(
        "verifiers",
        next,
        `独立验证 ${name}`,
        async (cwd) => {
          const report = await this.actors.ask(
            "verifiers",
            name,
            cwd,
            `独立验证候选 ${next} 相比最新稳定 ${base} 是否实际提升。对照实测，排除噪声；无需最终达标。不得违反硬约束或牺牲更高优先级目标；未明确允许的权衡不通过。\n${item.markdown}`,
            verdict,
            '{"improved":true,"constraintsPassed":true,"evidence":"对照报告"}'
          );
          await git.assertTested(cwd, next);
          return report;
        },
        item.id,
        branch
      );
      return { name, check };
    });
    let accepted = true;
    for (const { name, check } of checks) {
      const missing = await requestRole(
        this.dir,
        item,
        check.value,
        check.file
      );
      const ok =
        !missing && check.value.improved && check.value.constraintsPassed;
      item.markdown += `\n\n${name} 验证 ${tip} → ${next} 对比 ${base}：${
        ok ? "有效" : "无效或违反约束"
      } ${check.value.evidence} ${link(check.file)}`;
      if (!ok) accepted = false;
    }
    await save(this.dir, item);
    if (!accepted) return;
    const passed = await this.track(
      "integration",
      next,
      "集成测试",
      item.id,
      branch,
      (node) =>
        this.tree(node, async (cwd) => {
          node.state = "running";
          node.prompt = this.testCommand;
          const file = join(this.dir, "evidence", `${randomUUID()}.log`);
          let output: string;
          let ok = true;
          try {
            const result = await promisify(exec)(this.testCommand, {
              cwd,
              timeout: 3600000,
              maxBuffer: 16777216,
            });
            output = result.stdout + "\n" + result.stderr;
            await git.assertTested(cwd, next);
          } catch (e) {
            ok = false;
            output =
              describe(e) +
              "\n" +
              String((e as { stdout?: string }).stdout ?? "");
          }
          await atomicWriteFile(
            file,
            `${next}\n${this.testCommand}\n${output}`
          );
          item.markdown += `\n\n集成 ${next} ${ok ? "通过" : "失败，未合入"} ${link(
            file
          )}`;
          await save(this.dir, item);
          node.evidence = file;
          if (!ok) {
            node.state = "failed";
            node.error = "集成测试未通过，请查看证据";
          }
          return ok;
        })
    );
    if (!passed) return;
    await this.ready();
    await withAtomicLock(this.dir, async () => {
      if (!this.running || this.disposed) throw new Error("已暂停合入");
      await git.promote(this.root, this.branch, base, next);
      this.scan = true;
      this.skipped.clear();
      item.markdown += `\n\n已合入 ${this.branch}：${base} → ${next}`;
      await save(this.dir, item);
    });
    return true;
  }
  private async close(item: Issue, name: string) {
    const base = await this.head();
    const report = await this.roleTree(
      "verifiers",
      base,
      `总结`,
      (cwd) =>
        this.actors.ask(
          "verifiers",
          name,
          cwd,
          `根据当前稳定版本 ${base} 判断该问题是否完全解决，不是要求最终用户目标达标。未完全解决（包括所有方案失败）必须写明剩余问题；只有确认问题消失可返回空 remaining。总结每个动作、有效及无效结果、证据。可复用经验通过项目 subagent 使用 llm-wiki 的 wiki_begin_ingest → wiki_commit_ingest 归档（authorRole verifier）。\n${item.markdown}`,
          conclusion,
          '{"remaining":"剩余问题或空字符串","evidence":"结论及依据"}'
        ),
      item.id
    );
    if (await requestRole(this.dir, item, report.value, report.file)) {
      this.skipped.add(item.id);
      return;
    }
    item.markdown += `\n\n## 结论 ${base}\n${report.value.evidence} ${link(
      report.file
    )}`;
    if (report.value.remaining.trim()) {
      const context = item.markdown
        .split("\n\n## 上轮动作")[0]
        .split("\n\n## 本轮尝试")[0];
      const history = item.markdown.split("\n\n## 本轮尝试\n").pop()!;
      const child = issue(
        report.value.remaining.split("\n")[0],
        item.goal,
        item.priority,
        `来源：[${item.id}](${item.id}.md) · 稳定版本 ${base}\n\n剩余问题：${
          report.value.remaining
        }\n\n${context.slice(
          context.indexOf("## 生产依据")
        )}\n\n## 上轮动作、有效与无效结果及证据\n${history}\n\n## 本轮尝试\n`,
        item.id
      );
      await save(this.dir, child);
      item.markdown += `\n\n派生：[${child.id}](${child.id}.md)`;
      if (item.parent && !this.scan) this.skipped.add(child.id);
    }
    item.closed = true;
    await save(this.dir, item);
  }
}
