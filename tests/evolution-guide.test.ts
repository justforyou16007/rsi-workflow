import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Actors, loadRoles, type Family } from "../server/evolution/actors.js";
import {
  evolutionGuide,
  installGuide,
  RSI_CLAUDE_SIGNATURE,
} from "../server/templates/claude-md.js";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { rsiSettingsSchema } from "../shared/settings.js";

it("reads current project guidance for every family even outside the project checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-guide-"));
  const dir = join(root, ".rsi");
  const prompts: string[] = [];
  const run = vi.fn(async (_prompt: string) => ({ status: "idle", lastMessage: "true" }));
  const archive = vi.fn(async () => {});
  const observe = vi.fn();
  const list = vi.fn(async () => ({
    entries: [{ agent: { cwd: root, provider: "claude", model: "proxy/main" } }],
    pageInfo: { nextCursor: null },
  }));
  const paseo = {
    agents: {
      list,
      create: async ({ config, labels }: {
        config: { systemPrompt: string; provider: string };
        labels: { rsiRole: Family };
      }) => {
        expect(["solver", "verifier"]).toContain(labels.rsiRole);
        expect(config.provider).toBe("claude/proxy/main");
        prompts.push(config.systemPrompt);
        return {
          id: `agent-${prompts.length}`,
          run,
          archive,
        };
      },
    },
  } as unknown as ServerPaseoApi;
  try {
    const [roles] = await Promise.all([loadRoles(dir), loadRoles(dir)]);
    expect(Object.keys(roles)).toEqual(["solver", "verifier"]);
    const actors = new Actors(
      paseo,
      rsiSettingsSchema.parse({
        evolutionProviderOverride: "  ",
      }),
      roles,
      dir,
      async () => {},
      undefined,
      observe
    );
    for (const family of Object.keys(roles) as Family[]) {
      await writeFile(
        join(root, "CLAUDE.md"),
        `## 元工作流\r\n当前规则-${family}\r\n## 主会话职责\r\n主会话专用\r\n## 角色工作约束\r\n复现实验\r\n## 红线\r\n不得清库`
      );
      const { value, file } = await actors.ask(
        family,
        "general",
        tmpdir(),
        "测试",
        z.boolean(),
        "true"
      );
      expect(value).toBe(true);
      expect(await readFile(file, "utf8")).toBe("true");
      expect(observe).toHaveBeenCalledWith(tmpdir(), expect.objectContaining({
        agentId: `agent-${prompts.length}`,
        model: "claude/proxy/main",
      }));
      expect(observe).toHaveBeenCalledWith(tmpdir(), { evidence: file });
      const prompt = prompts.at(-1)!;
      for (const rule of [
        `当前规则-${family}`,
        roles[family].general,
        "复现实验",
        "不得清库",
      ])
        expect(prompt).toContain(rule);
      expect(prompt).not.toContain("主会话专用");
      expect(prompt).toContain("你和所有 Subagent 都不得运行或委托运行");
      expect(prompt).toContain(family === "solver"
        ? "只有明确授权的 Solver execute 任务才能在指定工作分支提交"
        : "仅在发现明确的证据缺口时");
    }
    const again = await actors.ask("solver", "general", tmpdir(), "下一阶段", z.boolean(), "true");
    expect(again.value).toBe(true);
    expect(observe).toHaveBeenCalledWith(tmpdir(), expect.objectContaining({ agentId: "agent-3" }));
    expect(archive).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenLastCalledWith("下一阶段\n\n最终仅返回合法 JSON，格式：true。", { timeoutMs: 3600000 });
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps custom redlines on upgrade and excludes legacy dispatch instructions", () => {
  const old = `${RSI_CLAUDE_SIGNATURE}\n## 元工作流\nworker ↔ verifier\nrsi_launch_workflow\n## 角色工作约束\n通知 worker\n## 红线\n禁止写生产库`;
  const updated = installGuide(old);
  expect(installGuide(updated)).toBe(updated);
  for (const guide of [old, updated, ""]) {
    const { workflow, rules } = evolutionGuide(guide);
    expect(workflow).toContain("wiki_list_index");
    expect(workflow).toContain("wiki_commit_ingest");
    expect(workflow).not.toMatch(/rsi_launch_workflow|通知 worker/);
    if (guide) expect(rules).toContain("禁止写生产库");
  }
});


it("does not inject retired four-family workflows from installed guides", () => {
  const old = `${RSI_CLAUDE_SIGNATURE}\n## 元工作流\n旧指令\n## 角色工作约束\n- 消费者：先复现再自测。\n## 红线\n禁止修改生产配置`;
  const { workflow, rules } = evolutionGuide(old);
  expect(workflow).not.toMatch(/旧指令|消费者|自测/);
  expect(workflow).toContain("只审计插件已完成的验证过程和证据");
  expect(rules).toContain("禁止修改生产配置");
});
