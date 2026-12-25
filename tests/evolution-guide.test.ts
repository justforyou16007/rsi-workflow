import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const list = vi.fn(async () => ({
    entries: [{ agent: { cwd: root, provider: "claude", model: "proxy/main" } }],
    pageInfo: { nextCursor: null },
  }));
  const paseo = {
    agents: {
      list,
      create: async ({ config }: { config: { systemPrompt: string; provider: string } }) => {
        expect(config.provider).toBe("claude/proxy/main");
        prompts.push(config.systemPrompt);
        return {
          run: async () => ({ status: "idle", lastMessage: "true" }),
          archive: async () => {},
        };
      },
    },
  } as unknown as ServerPaseoApi;
  try {
    const roles = await loadRoles(dir);
    const actors = new Actors(
      paseo,
      rsiSettingsSchema.parse({
        evolutionProviderOverride: "  ",
      }),
      roles,
      dir,
      async () => {}
    );
    for (const family of Object.keys(roles) as Family[]) {
      await writeFile(
        join(root, "CLAUDE.md"),
        `## 元工作流\r\n当前规则-${family}\r\n## 主会话职责\r\n主会话专用\r\n## 角色工作约束\r\n复现实验\r\n## 红线\r\n不得清库`
      );
      await actors.ask(
        family,
        "general",
        tmpdir(),
        "测试",
        z.boolean(),
        "true"
      );
      const prompt = prompts.at(-1)!;
      for (const rule of [
        `当前规则-${family}`,
        roles[family].general,
        "复现实验",
        "不得清库",
      ])
        expect(prompt).toContain(rule);
      expect(prompt).not.toContain("主会话专用");
    }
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
