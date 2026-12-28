import { mkdtemp, readFile, writeFile, rm, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi } from "vitest";
import { requestRole, RoleReviews } from "../server/evolution/reviews.js";
import type { ServerPaseoApi } from "../server/paseo-types.js";

it.each(["local", "install", "dismiss"])("role review: %s", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "role-review-"));
  try {
    const dir = join(root, ".rsi"),
      library = join(root, "library");
    const reviews = new RoleReviews(library);
    const need = {
      roleNeed: {
        family: "verifier",
        name: "stats",
        reason: "没有统计验证者",
        evidence: "重复实验结果波动",
        proposal: "独立分析统计显著性",
      },
    };
    const source = { id: "solver-01", goal: "G001", priority: 1 };
    const other = { id: "verifier-01", goal: "G002", priority: 0 };
    const legacy = join(dir, "issues", "ISSUE-previous.md");
    await mkdir(join(dir, "issues"), { recursive: true });
    await writeFile(legacy, "旧 Issue 必须原样保留");
    expect(await requestRole(dir, source, null, "log.json")).toBe(false);
    await expect(requestRole(dir, source, { roleNeed: { ...need.roleNeed, family: "verifiers" } }, "log.json")).rejects.toThrow();
    await Promise.all(
      [source, source, other].map((i) => requestRole(dir, i, need, "log.json"))
    );
    const folder = join(dir, "role-reviews");
    const records = await readdir(folder);
    expect(records).toHaveLength(1);
    const record = async () => JSON.parse(await readFile(join(folder, records[0]), "utf8"));
    const { id } = await record();
    expect((await record()).sources.sort()).toEqual([source.id, other.id].sort());
    expect(await readdir(join(dir, "issues"))).toEqual(["ISSUE-previous.md"]);
    expect(await readFile(legacy, "utf8")).toBe("旧 Issue 必须原样保留");
    const create = vi.fn(async () => ({ id: "review" }));
    const paseo = {
      agents: {
        create,
        ref: () => ({
          refresh: async () => ({ agent: { labels: { rsiReview: id } } }),
        }),
      },
    } as unknown as ServerPaseoApi;
    const run = (
      action: Parameters<RoleReviews["handle"]>[0]["action"],
      draft?: string,
      name = "stats"
    ) =>
      reviews.handle(
        {
          projectRootPath: root,
          id,
          action,
          draft,
          name,
          install: mode === "install",
        },
        paseo,
        "claude"
      );
    const shared = join(library, "verifier", "stats.md"),
      local = join(dir, "roles", "verifier", "stats.md");
    expect(await run("list")).toMatchObject({
      cards: [{ id, name: "stats", family: "verifier" }],
    });
    expect(create).not.toHaveBeenCalled();
    if (mode === "dismiss") {
      await run("dismiss");
      expect((await record()).status).toBe("dismissed");
      await expect(readFile(shared)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    await Promise.all([run("open"), run("open")]);
    expect(create).toHaveBeenCalledTimes(1);
    const path = join(dir, "role-drafts", id + ".md");
    await writeFile(path, "初稿");
    expect(await run("preview")).toEqual({ draft: "初稿" });
    await writeFile(path, "修改后");
    await expect(run("approve", "初稿")).rejects.toThrow("草稿已变化");
    await expect(run("approve", "修改后", "../bad")).rejects.toThrow();
    await expect(readFile(shared)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(library, "verifier"), { recursive: true });
    await writeFile(join(library, "verifier", "taken.md"), "旧模板");
    await expect(run("approve", "修改后", "taken")).rejects.toThrow("同名角色");
    await run("preview");
    await run("approve", "修改后");
    expect(await readFile(shared, "utf8")).toBe("修改后");
    if (mode === "install")
      expect(await readFile(local, "utf8")).toBe("修改后");
    else
      await expect(readFile(local)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await record()).status).toBe("approved");
    expect(await run("list")).toEqual({ cards: [] });
    await requestRole(dir, source, need, "duplicate.json");
    expect(await run("list")).toEqual({ cards: [] });
    await requestRole(dir, { ...source, id: "next-round-task" }, need, "next.json");
    expect(await run("list")).toMatchObject({ cards: [{ family: "verifier" }] });
    await expect(run("approve", "修改后")).rejects.toThrow("已处理");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
