import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify, TextDecoder } from "node:util";
import type {
  AgentTimelineItem,
  ToolCallDetail,
} from "@getpaseo/protocol/agent-types";
import type { ServerPaseoApi } from "../paseo-types.js";

const run = promisify(execFile);
const previewLimit = 24 * 1024;
const activityLimit = 40;
const fieldLimit = 2 * 1024;
const truncated = "\n[… truncated]";

function clip(text: string, limit = previewLimit): string {
  return text.length > limit ? text.slice(0, limit) + truncated : text;
}

// Pick only display fields. Never serialize provider metadata, raw payloads,
// attached agent messages, or sub-agent logs into the preview.
function toolFields(detail: ToolCallDetail): (string | undefined)[] {
  switch (detail.type) {
    case "shell":
      return [
        detail.command,
        detail.output,
        typeof detail.exitCode === "number"
          ? `退出码：${detail.exitCode}`
          : undefined,
      ];
    case "read":
    case "write":
      return [detail.filePath, detail.content];
    case "edit":
      return [detail.filePath, detail.unifiedDiff ?? detail.newString];
    case "search":
      return [
        detail.query,
        detail.content,
        ...(detail.filePaths?.slice(0, 8) ?? []),
      ];
    case "fetch":
      return [detail.url, detail.result];
    case "worktree_setup":
      return [detail.worktreePath, detail.log];
    case "sub_agent":
      return [detail.description];
    case "plain_text":
      return [detail.label, detail.text];
    case "plan":
      return [detail.text];
    default:
      return [];
  }
}

function publicEntry(item: AgentTimelineItem): string | undefined {
  switch (item.type) {
    case "user_message":
      return `任务输入：${clip(item.text, fieldLimit)}`;
    case "assistant_message":
      return `Agent：${clip(item.text, fieldLimit)}`;
    case "tool_call": {
      const fields = toolFields(item.detail)
        .filter(
          (field): field is string =>
            typeof field === "string" && field.length > 0
        )
        .map((field) => clip(field, fieldLimit));
      return [`工具：${clip(item.name, 128)} (${item.status})`, ...fields].join(
        "\n"
      );
    }
    default:
      return undefined;
  }
}

/** Summarize only the public, projected Paseo events, never model reasoning. */
export async function traceSummary(paseo: ServerPaseoApi, agentId?: string) {
  if (!agentId) return "";
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: activityLimit,
      });
    if (page.error) return "";
    const events: string[] = [];
    let calls = 0;
    for (const { item } of page.entries) {
      if (item.type === "tool_call") {
        calls++;
        const subject = toolFields(item.detail)[0]?.split("\n")[0] ?? "";
        events.push(`${item.name} · ${item.status} ${clip(subject, 100)}`);
      } else if (item.type === "assistant_message")
        events.push(`回复 · ${clip(item.text.trim(), 180)}`);
    }
    if (!events.length) return "";
    return [
      `Paseo 最近 ${page.entries.length} 条事件 · ${calls} 次工具调用`,
      ...events.slice(-10),
    ].join("\n");
  } catch {
    return "";
  }
}

async function activity(
  paseo: ServerPaseoApi,
  agentId?: string
): Promise<string> {
  if (!agentId) return "此任务暂无 Agent。";
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: activityLimit,
    });
    if (page.error) return "暂时无法读取 Agent 活动。";
    const entries = page.entries.slice(-activityLimit);
    const visible = entries.flatMap(({ item }) => publicEntry(item) ?? []);
    const older = page.hasOlder || page.entries.length > entries.length;
    // Prefer the most recent public activity when even one page exceeds the text budget.
    let result = "";
    for (let i = visible.length - 1; i >= 0; i--) {
      const entry = clip(visible[i], previewLimit);
      if (result && entry.length + result.length + 2 > previewLimit) {
        return `[已省略较早的活动]\n\n${result}`;
      }
      result = result ? `${entry}\n\n${result}` : entry;
    }
    return (
      (older ? "[已省略较早的活动]\n\n" : "") + (result || "近期暂无公开活动。")
    );
  } catch {
    return "暂时无法读取 Agent 活动。";
  }
}

async function git(
  cwd: string,
  args: string[],
  maxBuffer = previewLimit,
  preview = true
): Promise<string> {
  try {
    const { stdout } = await run(
      "git",
      [
        "--no-pager",
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd,
        maxBuffer,
        timeout: 3000,
        killSignal: "SIGKILL",
        env: {
          ...process.env,
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        encoding: "utf8",
      }
    );
    return stdout.trimEnd();
  } catch (error) {
    const e = error as { code?: unknown; stdout?: unknown };
    if (
      preview &&
      e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      typeof e.stdout === "string" &&
      e.stdout
    ) {
      return e.stdout.slice(0, maxBuffer) + truncated;
    }
    throw error;
  }
}

async function changes(cwd: string, base: string): Promise<string> {
  try {
    // Worktree diffs/status may otherwise run configured clean/process filters,
    // even with external diff and text conversion disabled.
    const keys = await git(
      cwd,
      ["config", "--null", "--name-only", "--list"],
      64 * 1024,
      false
    );
    const filters = new Set(
      keys.split("\0").flatMap((key) => {
        const match = /^(filter\..+)\.(clean|process|required)$/s.exec(key);
        return match ? [match[1]] : [];
      })
    );
    // An '=' in a subsection name cannot be represented safely in a -c assignment.
    if ([...filters].some((filter) => filter.includes("=")))
      return "Changes are unavailable for this worktree.";
    const config = [...filters].flatMap((filter) => [
      "-c",
      `${filter}.clean=`,
      "-c",
      `${filter}.process=`,
      "-c",
      `${filter}.required=false`,
    ]);
    const diff = [
      ...config,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--submodule=short",
      "--ignore-submodules=dirty",
    ];
    const status = await git(cwd, [
      ...config,
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=dirty",
      "--",
    ]);
    const show = async (args: string[]) =>
      git(cwd, [...diff, ...args, "--"], previewLimit / 2).catch(
        () => "Diff unavailable."
      );
    const committed = async () => {
      try {
        const hash = await git(
          cwd,
          ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`],
          256,
          false
        );
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash))
          return "Base commit unavailable.";
        return await show([hash, "HEAD"]);
      } catch {
        return "Base commit unavailable.";
      }
    };
    const [history, staged, unstaged] = await Promise.all([
      committed(),
      show(["--cached"]),
      show([]),
    ]);
    return [
      `工作目录状态：\n${status || "干净"}`,
      `相对基础版本的已提交变更：\n${history || "无"}`,
      `已暂存：\n${staged || "无"}`,
      `未暂存：\n${unstaged || "无"}`,
    ].join("\n\n");
  } catch {
    return "Changes are unavailable for this worktree.";
  }
}

async function evidence(path: string): Promise<string> {
  const unavailable =
    "Evidence preview unavailable: expected a regular UTF-8 file at the recorded path.";
  try {
    if (!isAbsolute(path) || process.platform === "win32") return unavailable;
    const file = resolve(path);
    if ((await realpath(file)) !== file) return unavailable;
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1) return unavailable;
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        (await realpath(file)) !== file
      ) {
        return unavailable;
      }
      const bytes = Buffer.alloc(previewLimit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          length,
          bytes.length - length,
          length
        );
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (bytes.subarray(0, length).includes(0)) return unavailable;
      const limited = length > previewLimit;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, Math.min(length, previewLimit)),
        { stream: limited }
      );
      return text + (limited ? truncated : "") || "Evidence file is empty.";
    } finally {
      await handle.close();
    }
  } catch {
    return unavailable;
  }
}

/** Inspect only task metadata selected by the server, never caller-supplied paths or agent IDs. */
export async function inspectTask(
  paseo: ServerPaseoApi,
  task: {
    agentId?: string;
    cwd?: string;
    base: string;
    evidence?: string;
    ended?: number;
    prompt?: string;
  },
  tab: "activity" | "changes" | "task" | "evidence"
): Promise<string> {
  switch (tab) {
    case "activity":
      return activity(paseo, task.agentId);
    case "changes":
      if (task.ended !== undefined) return "任务结束后无法查看实时变更。";
      return task.cwd ? changes(task.cwd, task.base) : "此任务暂无工作目录。";
    case "task":
      return task.prompt ? clip(task.prompt) : "暂无任务说明。";
    case "evidence":
      return task.evidence ? evidence(task.evidence) : "暂无证据。";
  }
}
