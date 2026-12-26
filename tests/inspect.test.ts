import { execFileSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectTask } from "../server/evolution/inspect.js";
import type { ServerPaseoApi } from "../server/paseo-types.js";

function mockPaseo() {
  const refetch = vi.fn();
  const ref = vi.fn(() => ({ timeline: { refetch } }));
  return {
    paseo: { agents: { ref } } as unknown as ServerPaseoApi,
    ref,
    refetch,
  };
}

const task = { base: "unused" };

describe("inspectTask activity and prompt", () => {
  it("refetches the Paseo tail and only displays public messages and selected tool fields", async () => {
    const { paseo, ref, refetch } = mockPaseo();
    const items = [
      { type: "user_message", text: "Build it" },
      { type: "reasoning", text: "PRIVATE reasoning" },
      { type: "notification", message: "PRIVATE notice" },
      {
        type: "tool_call",
        name: "Bash",
        status: "completed",
        metadata: { text: "PRIVATE metadata" },
        error: { text: "PRIVATE error" },
        agentMessage: { text: "PRIVATE attached message" },
        detail: {
          type: "shell",
          command: "npm test",
          output: "Tests passed",
          reasoning: "PRIVATE field",
          exitCode: 0,
        },
      },
      {
        type: "tool_call",
        name: "Agent",
        status: "completed",
        detail: {
          type: "sub_agent",
          description: "Check tests",
          log: "PRIVATE sub-agent log",
        },
      },
      {
        type: "tool_call",
        name: "Other",
        status: "failed",
        detail: {
          type: "unknown",
          input: { text: "PRIVATE input" },
          output: { text: "PRIVATE output" },
        },
      },
      { type: "assistant_message", text: "Done" },
    ];
    refetch.mockResolvedValueOnce({
      entries: items.map((item) => ({ item })),
      error: null,
      hasOlder: true,
    });
    const recorded = { ...task, agentId: "task-agent", ended: 1 };
    const result = await inspectTask(paseo, recorded, "activity");
    expect(ref).toHaveBeenCalledWith("task-agent");
    expect(refetch).toHaveBeenCalledWith({
      direction: "tail",
      projection: "projected",
      limit: 40,
    });
    expect(result).toContain("已省略较早的活动");
    expect(result).toContain("任务输入：Build it");
    expect(result).toContain(
      "工具：Bash (completed)\nnpm test\nTests passed\n退出码：0"
    );
    expect(result).toContain("Check tests");
    expect(result).toContain("工具：Other (failed)");
    expect(result).toContain("Agent：Done");
    expect(result).not.toContain("PRIVATE");
    refetch.mockResolvedValueOnce({
      entries: [{ item: { type: "assistant_message", text: "Fresh" } }],
      error: null,
    });
    expect(await inspectTask(paseo, recorded, "activity")).toBe("Agent：Fresh");
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("bounds output, favors newer activity, and hides RPC errors", async () => {
    const { paseo, refetch } = mockPaseo();
    const recorded = { ...task, agentId: "task-agent" };
    refetch.mockResolvedValueOnce({
      entries: Array.from({ length: 70 }, (_, i) => ({
        item: {
          type: "assistant_message",
          text: `message ${i} ${"x".repeat(10_000)}`,
        },
      })),
    });
    const result = await inspectTask(paseo, recorded, "activity");
    expect(result.length).toBeLessThan(25_000);
    expect(result).toContain("message 69");
    expect(result).not.toContain("message 0 ");
    expect(result).toContain("truncated");
    refetch.mockRejectedValueOnce(new Error("PRIVATE RPC error"));
    expect(await inspectTask(paseo, recorded, "activity")).toBe(
      "暂时无法读取 Agent 活动。"
    );
    expect(await inspectTask(paseo, task, "activity")).toMatch(/暂无 Agent/);
  });

  it("shows the bounded recorded prompt without querying Paseo", async () => {
    const { paseo, ref } = mockPaseo();
    expect(
      await inspectTask(paseo, { ...task, prompt: "Task prompt" }, "task")
    ).toBe("Task prompt");
    expect(
      await inspectTask(paseo, { ...task, prompt: "x".repeat(30_000) }, "task")
    ).toMatch(/truncated/);
    expect(await inspectTask(paseo, task, "task")).toMatch(/暂无任务说明/);
    expect(ref).not.toHaveBeenCalled();
  });
});

describe("inspectTask local previews", () => {
  let cwd: string;
  const { paseo } = mockPaseo();
  beforeEach(async () => {
    cwd = await mkdtemp(join(await realpath(tmpdir()), "rsi-inspect-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  function git(...args: string[]) {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  it("shows committed, staged, unstaged, and untracked changes without updating the index or running configured helpers", async () => {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.fsmonitor", "false");
    await writeFile(
      join(cwd, ".gitattributes"),
      "*.txt diff=probe filter=probe\n"
    );
    await writeFile(join(cwd, "tracked.txt"), "original\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    await writeFile(join(cwd, "tracked.txt"), "committed edit\n");
    git("commit", "-qam", "committed");
    await writeFile(join(cwd, "tracked.txt"), "staged edit\n");
    git("add", "tracked.txt");
    await writeFile(join(cwd, "tracked.txt"), "unstaged edit\n");
    await writeFile(join(cwd, "untracked.txt"), "not in the patch\n");
    git("config", "diff.probe.command", "touch external-ran");
    git("config", "diff.probe.textconv", "touch textconv-ran");
    git("config", "filter.probe.clean", "touch clean-ran");
    git("config", "filter.probe.process", "touch process-ran");
    git("config", "filter.probe.required", "true");
    git("config", "core.fsmonitor", "touch fsmonitor-ran");
    const index = await readFile(join(cwd, ".git/index"));
    const recorded = { cwd, base };
    const output = await inspectTask(paseo, recorded, "changes");
    expect(output).toContain("MM tracked.txt");
    expect(output).toContain("?? untracked.txt");
    expect(output).not.toContain("not in the patch");
    expect(output).toContain("+committed edit");
    expect(output).toContain("+staged edit");
    expect(output).toContain("+unstaged edit");
    expect(await readFile(join(cwd, ".git/index"))).toEqual(index);
    for (const name of [
      "external",
      "textconv",
      "clean",
      "process",
      "fsmonitor",
    ]) {
      await expect(readFile(join(cwd, `${name}-ran`))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(
      await inspectTask(
        paseo,
        { ...recorded, base: "--not-a-revision" },
        "changes"
      )
    ).toContain("Base commit unavailable");
    expect(
      await inspectTask(paseo, { ...recorded, ended: 0 }, "changes")
    ).toMatch(/任务结束后/);
    expect(
      await inspectTask(
        paseo,
        { ...recorded, cwd: join(cwd, "removed") },
        "changes"
      )
    ).toMatch(/unavailable/i);
  });

  it("previews only bounded regular text files, independently of task cwd", async () => {
    const path = join(cwd, "evidence.json");
    await writeFile(path, '{"evidence":"verified"}');
    const preview = (evidence: string) =>
      inspectTask(
        paseo,
        { ...task, cwd: "/removed", ended: 1, evidence },
        "evidence"
      );
    expect(await preview(path)).toBe('{"evidence":"verified"}');
    await writeFile(
      path,
      "x".repeat(24 * 1024 - 1) + "测" + "y".repeat(30_000)
    );
    const output = await preview(path);
    expect(output.length).toBeLessThan(25_000);
    expect(output).toMatch(/truncated/);
    expect(output).not.toMatch(/�|yyyy/);
    await writeFile(path, Buffer.from([0x61, 0, 0x62]));
    expect(await preview(path)).toMatch(/unavailable/i);
    await writeFile(path, Buffer.from([0xff, 0xfe]));
    expect(await preview(path)).toMatch(/unavailable/i);
    await writeFile(path, "do not follow links");
    await symlink(path, join(cwd, "symlink"));
    await link(path, join(cwd, "hardlink"));
    await mkdir(join(cwd, "subdir"));
    await writeFile(
      join(cwd, "subdir", "report"),
      "do not follow parent links"
    );
    await symlink(join(cwd, "subdir"), join(cwd, "dirlink"));
    for (const name of [
      "symlink",
      "hardlink",
      "dirlink/report",
      "missing",
      "subdir",
    ]) {
      expect(await preview(join(cwd, name))).toMatch(/unavailable/i);
    }
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(cwd, "fifo")]);
      expect(await preview(join(cwd, "fifo"))).toMatch(/unavailable/i);
    }
    expect(await preview("evidence.json")).toMatch(/unavailable/i);
    expect(await inspectTask(paseo, task, "evidence")).toMatch(/暂无证据/);
  });
});
